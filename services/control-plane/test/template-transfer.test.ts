import assert from "node:assert/strict";
import test from "node:test";
import { createMemory, getMemory } from "../src/memory-store.js";
import { createMemoryCollection, createMemoryShare } from "../src/memory-sharing-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { ensureWorkspace } from "../src/workspace-store.js";
import { buildPublishedTemplate, getJson, postJson, resetTestRoot, seedTemplate, startTestServer } from "./helpers.js";

test("Workflow Template export is portable and import always creates a draft", async () => {
  resetTestRoot();
  seedTemplate(buildPublishedTemplate({
    template_id: "portable-source",
    metadata: { workspace_id: "default", api_token: "should-not-leak" },
    nodes: [{
      ...buildPublishedTemplate().nodes[0],
      agent_id: "private-agent",
      config: { provider_connection_id: "private-connection", api_key: "secret", safe: true },
    }],
  }));
  const server = await startTestServer();
  try {
    const exported = await getJson(`${server.baseUrl}/api/templates/portable-source/export`);
    assert.equal(exported.status, 200);
    assert.equal(exported.body.kind, "workflow_template");
    assert.equal(exported.body.template.workspace_scope, undefined);
    assert.equal(exported.body.template.metadata.workspace_id, undefined);
    assert.equal(exported.body.template.nodes[0].agent_id, null);
    assert.equal(exported.body.template.nodes[0].config.provider_connection_id, undefined);
    assert.equal(exported.body.template.nodes[0].config.api_key, undefined);
    assert.equal(exported.body.template.nodes[0].config.safe, true);

    const imported = await postJson(`${server.baseUrl}/api/templates/import`, { template: exported.body });
    assert.equal(imported.status, 201);
    assert.notEqual(imported.body.template_id, "portable-source");
    assert.equal(imported.body.status, "draft");
    assert.equal(imported.body.workspace_scope, "default");
    assert.equal(imported.body.metadata.import_source.template_id, "portable-source");
    assert.equal(imported.body.nodes[0].agent_id, null);
    const conflict = await postJson(`${server.baseUrl}/api/templates/import`, {
      template: exported.body,
      template_id: "portable-source",
    });
    assert.equal(conflict.status, 409);
  } finally {
    await server.close();
  }
});

test("derive-from-shared imports only for an authorized Workspace and preserves share lineage", async () => {
  resetTestRoot();
  ensureWorkspace({ workspaceId: "beta", name: "Beta", createdBy: "test" });
  ensureWorkspace({ workspaceId: "gamma", name: "Gamma", createdBy: "test" });
  seedTemplate(buildPublishedTemplate({ template_id: "shared-source", name: "Shared Source" }));
  const server = await startTestServer();
  try {
    const exported = await getJson(`${server.baseUrl}/api/templates/shared-source/export`);
    const share = runWithSystemWorkspaceContext("default", () => {
      const collection = createMemoryCollection({ name: "Template Team", kind: "team", member_workspace_ids: ["beta"] });
      const memory = createMemory({ content: JSON.stringify(exported.body) });
      return createMemoryShare({ collection_id: collection.collection_id, memory_id: memory.memory_id, target_workspace_ids: ["beta"] });
    });
    const derived = await postJson(`${server.baseUrl}/api/templates/derive-from-shared`, {
      share_id: share.share_id,
      name: "Beta Shared Copy",
    }, { "x-my-mate-workspace-id": "beta" });
    assert.equal(derived.status, 201);
    assert.equal(derived.body.workspace_scope, "beta");
    assert.equal(derived.body.status, "draft");
    assert.equal(derived.body.name, "Beta Shared Copy");
    assert.equal(derived.body.metadata.shared_source.share_id, share.share_id);
    assert.equal(getMemory(share.source_memory_id)?.workspace_id, "default");

    const forbidden = await postJson(`${server.baseUrl}/api/templates/derive-from-shared`, { share_id: share.share_id }, { "x-my-mate-workspace-id": "gamma" });
    assert.equal(forbidden.status, 403);
  } finally {
    await server.close();
  }
});
