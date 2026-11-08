import assert from "node:assert/strict";
import test from "node:test";
import { saveDagProposal } from "../src/dag-proposal-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { seedCompletedDag } from "./helpers/completed-dag-fixture.js";
import { getJson, postJson, startTestServer } from "./helpers.js";
import type { AgentDagNode, DagDefinitionNode, DagProposalAssignment, DagProposalRecord } from "../src/types.js";

async function patchJson(url: string, body: unknown) {
  const response = await fetch(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text.trim() ? JSON.parse(text) : null };
}

/** What Studio sends: the editable fields only, with a model for the steps the person moved. */
function studioAssignments(proposal: { assignments: DagProposalAssignment[] }, moved: Record<string, { provider: string; model: string }>) {
  return proposal.assignments.map((item) => ({
    node_id: item.node_id, node_name: item.node_name ?? null, agent_id: item.agent_id ?? null,
    provider: moved[item.node_id]?.provider ?? null, model: moved[item.node_id]?.model ?? null,
    allowed_tools: item.allowed_tools ?? [], allowed_skills: item.allowed_skills ?? [],
    input_context: item.input_context ?? null, output_contract: item.output_contract ?? null, metadata: item.metadata ?? {},
  }));
}

/** The completed DAG must be seeded before the server starts: seeding resets the data directory. */
function seedConfirmedDag(workerRouting: "pinned" | "preferred") {
  const seeded = seedCompletedDag({ workerRouting });
  saveDagProposal({ ...seeded.proposal, status: "confirmed", compiled_agent_dag_id: seeded.dag.dag_id });
  return seeded;
}

async function saveFlowAndStartNewTask(baseUrl: string, seeded: ReturnType<typeof seedConfirmedDag>) {
  const { dag, mainBinding } = seeded;
  const saved = await postJson(`${baseUrl}/api/templates/promote`, { dag_id: dag.dag_id, template_id: "saved-flow" });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal(saved.body.publish_status, "published");

  const session = createSession({ title: "Reuse", created_by: "test", provider_connection_id: "promotion-provider", model: "promotion-model",
    agent_id: mainBinding.agent_id, agent_version: mainBinding.agent_version, agent_binding_mode: "pinned", defer_conversation_reply: true });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Summarize Globex Corp Q4" } });
  const created = await postJson(`${baseUrl}/api/sessions/${session.session_id}/dag-proposals`, { template_id: "saved-flow" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { sessionId: session.session_id, proposal: created.body.proposal };
}

async function compiledModels(baseUrl: string, dagId: string) {
  const detail = await getJson(`${baseUrl}/api/agent-dags/${encodeURIComponent(dagId)}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  return Object.fromEntries((detail.body.dag.nodes as AgentDagNode[])
    .filter((node) => node.binding_snapshot?.model)
    .map((node) => [node.definition_node_id ?? node.node_id, `${node.binding_snapshot.provider_connection_id}/${node.binding_snapshot.model}`]));
}

test("a saved workflow is reused, one step is moved to another model, and only that step changes", async () => {
  const seeded = seedConfirmedDag("preferred");
  const server = await startTestServer();
  try {
    const { sessionId, proposal } = await saveFlowAndStartNewTask(server.baseUrl, seeded);
    assert.deepEqual(proposal.dag_definition.nodes.map((node: DagDefinitionNode) => node.node_id), ["research", "write"]);
    assert.equal(proposal.dag_definition.source.template_id, "saved-flow");

    const patched = await patchJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposal.proposal_id}/assignments`, {
      assignments: studioAssignments(proposal, { write: { provider: "promotion-provider-b", model: "promotion-model-b" } }),
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const nodes = Object.fromEntries(patched.body.proposal.dag_definition.nodes.map((node: DagDefinitionNode) => [node.node_id, node.model_requirement ?? null]));
    assert.equal(nodes.write?.model, "promotion-model-b");
    assert.equal(nodes.research, null, "a step the person did not touch is not pinned");

    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposal.proposal_id}/confirm`, { confirmed_by: "test-user", start: false });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const models = await compiledModels(server.baseUrl, confirmed.body.agent_dag.dag_id);
    assert.equal(models.write, "promotion-provider-b/promotion-model-b");
    assert.equal(models.research, "promotion-provider/promotion-model");
  } finally {
    await server.close();
  }
});

test("a pinned Agent cannot be moved to another model, and confirmation says exactly why", async () => {
  const seeded = seedConfirmedDag("pinned");
  const server = await startTestServer();
  try {
    const { sessionId, proposal } = await saveFlowAndStartNewTask(server.baseUrl, seeded);
    const patched = await patchJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposal.proposal_id}/assignments`, {
      assignments: studioAssignments(proposal, { write: { provider: "promotion-provider-b", model: "promotion-model-b" } }),
    });
    assert.equal(patched.status, 200, "the edit itself is accepted; the conflict surfaces when the plan is confirmed");
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/dag-proposals/${proposal.proposal_id}/confirm`, { confirmed_by: "test-user", start: false });
    assert.equal(confirmed.status, 409);
    assert.equal(confirmed.body.code, "agent_capability_gap");
    const gaps = confirmed.body.capability_plan.gaps as Array<{ kind: string; value: string; requirement_id: string; blocking: boolean }>;
    const conflict = gaps.find((gap) => gap.value === "pinned_provider_conflict");
    assert.ok(conflict, JSON.stringify(gaps));
    assert.equal(conflict.blocking, true);
    assert.ok(conflict.requirement_id.endsWith(":write"), "names the step that was moved");
    assert.equal(gaps.some((gap) => gap.requirement_id.endsWith(":research")), false, "the untouched step has no gap");
  } finally {
    await server.close();
  }
});
