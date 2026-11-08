import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { saveDagProposal } from "../src/dag-proposal-store.js";
import { createMemory, getMemory } from "../src/memory-store.js";
import { createMemoryCollection, createMemoryShare } from "../src/memory-sharing-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { ensureWorkspace } from "../src/workspace-store.js";
import { seedCompletedDag } from "./helpers/completed-dag-fixture.js";
import { buildPublishedTemplate, getJson, postJson, resetTestRoot, seedTemplate, startTestServer } from "./helpers.js";

test("Workflow Template export is portable and import always creates a draft", async () => {
  resetTestRoot();
  seedTemplate(buildPublishedTemplate({
    template_id: "portable-source",
    metadata: { workspace_id: "default", api_token: "should-not-leak", initial_state: { attempts: 0 }, model_hints: { node_backend: { model: "portable-model", provider_connection_id: "private-connection" } } },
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
    assert.deepEqual(exported.body.template.metadata, { initial_state: { attempts: 0 }, model_hints: { node_backend: { model: "portable-model" } } });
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

test("a promoted workflow exports no task provenance, including when importing an older bundle", async () => {
  const { dag, proposal } = seedCompletedDag();
  ensureWorkspace({ workspaceId: "portable-target", name: "Portable target", createdBy: "test" });
  const review = proposal.dag_definition!.nodes.find((node) => node.node_id === "write")!;
  review.kind = "reviewer";
  review.agent_selector!.role = "reviewer";
  saveDagProposal({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id });
  const server = await startTestServer();
  try {
    const promoted = await postJson(`${server.baseUrl}/api/templates/promote`, { dag_id: dag.dag_id, template_id: "saved-private-task" });
    assert.equal(promoted.status, 201, JSON.stringify(promoted.body));
    const origin = promoted.body.metadata.promoted_from;
    assert.equal(origin.session_id, dag.session_id);
    const exported = await getJson(`${server.baseUrl}/api/templates/saved-private-task/export`);
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    const serialized = JSON.stringify(exported.body);
    for (const value of [origin.session_id, origin.dag_id, origin.source_objective]) assert.ok(!serialized.includes(value));
    assert.equal(exported.body.template.metadata.promoted_from, undefined);
    assert.equal(exported.body.template.nodes.find((node: { id: string }) => node.id === "write").config.agent_role, "reviewer");
    const imported = await postJson(`${server.baseUrl}/api/templates/import`, { template: {
      ...exported.body, template: { ...exported.body.template, metadata: { ...exported.body.template.metadata, promoted_from: origin } },
    } }, { "x-my-mate-workspace-id": "portable-target" });
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    assert.equal(imported.body.workspace_scope, "portable-target");
    assert.equal(imported.body.metadata.promoted_from, undefined);
    assert.deepEqual(imported.body.edges, exported.body.template.edges);
  } finally {
    await server.close();
  }
});

test("full-stack starter round-trips through a portable draft and preserves its review for different tasks", async () => {
  const starter = JSON.parse(readFileSync(new URL("../../../apps/studio/src/workflow-starters/full-stack-delivery.json", import.meta.url), "utf8"));
  const { mainBinding, workerBinding } = seedCompletedDag();
  const localVersion = getAgentVersion(workerBinding.agent_id, workerBinding.agent_version)!;
  const readTools = ["workspace_list", "workspace_search", "workspace_read_text"];
  const worker = upsertAgentDefinition({ name: "Local developer", version: {
    ...localVersion,
    workspace_policy: { ...localVersion.workspace_policy, write: true },
    tool_policy: { ...localVersion.tool_policy, allowed_tools: [...readTools, "workspace_apply_operations", "workspace_run_command"] },
  } }).version;
  const reviewer = upsertAgentDefinition({ name: "Local reviewer", version: { ...localVersion, role: "reviewer", tool_policy: {
    ...localVersion.tool_policy, allowed_tools: readTools,
  } } }).version;
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/templates/import`, { template: starter });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, "draft");
    const exported = await getJson(`${server.baseUrl}/api/templates/${created.body.template_id}/export`);
    const imported = await postJson(`${server.baseUrl}/api/templates/import`, { template: exported.body });
    assert.equal(imported.status, 201, JSON.stringify(imported.body));
    const templateId = imported.body.template_id;
    assert.equal(imported.body.nodes.every((node: { agent_id: unknown }) => node.agent_id === null), true);
    const rebound = await fetch(`${server.baseUrl}/api/templates/${templateId}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ nodes: imported.body.nodes.map((node: { id: string }) => {
        const selected = node.id === "review" ? reviewer : worker;
        return { ...node, agent_id: selected.agent_id, agent_version: selected.version };
      }) }),
    });
    assert.equal(rebound.status, 200, await rebound.text());
    assert.equal((await postJson(`${server.baseUrl}/api/templates/${templateId}/publish`, {})).status, 200);
    for (const objective of ["Add a filter to the orders page", "Show invoice status in the account view"]) {
      const session = createSession({ title: objective, created_by: "test", provider_connection_id: "promotion-provider", model: "promotion-model",
        agent_id: mainBinding.agent_id, agent_version: mainBinding.agent_version, agent_binding_mode: "pinned", defer_conversation_reply: true });
      createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: objective } });
      const planned = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals`, { template_id: templateId });
      assert.equal(planned.status, 201, JSON.stringify(planned.body));
      const definition = planned.body.proposal.dag_definition;
      assert.equal(definition.objective, objective);
      assert.equal(definition.source.template_id, templateId);
      const nodes = Object.fromEntries(definition.nodes.map((node: { node_id: string }) => [node.node_id, node]));
      assert.deepEqual(Object.keys(nodes), ["contract", "backend", "frontend", "integration", "review", "testing"]);
      assert.deepEqual(nodes.integration.depends_on.sort(), ["backend", "frontend"]);
      assert.equal(nodes.review.kind, "reviewer");
      assert.equal(nodes.review.agent_selector.role, "reviewer");
      assert.equal(nodes.review.max_tool_rounds, 8);
      assert.deepEqual(nodes.testing.depends_on, ["review"]);
      assert.ok(nodes.testing.objective.includes(objective));
      const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${planned.body.proposal.proposal_id}/confirm`, { start: false, confirmed_by: "test" });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.agent_dag.nodes.find((node: { definition_node_id: string }) => node.definition_node_id === "review").role, "reviewer");
    }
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
