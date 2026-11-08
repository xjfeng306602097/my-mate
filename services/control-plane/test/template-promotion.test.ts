import assert from "node:assert/strict";
import test from "node:test";
import { addAgentDagTask, createAgentDag, getAgentTask, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createDagProposal, saveDagProposal } from "../src/dag-proposal-store.js";
import { dagDefinitionFromWorkflowTemplate } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { getTemplate } from "../src/template-store.js";
import { summarizeTemplateReuse, templateTrustFor } from "../src/template-reuse-stats.js";
import {
  assertDagPromotable,
  assertTemplateRoundTrip,
  buildTemplateRequestFromDag,
  promoteDagToTemplateDraft,
  TemplatePromotionError,
} from "../src/template-promotion.js";
import type { AgentDagRecord, DagDefinition, WorkflowTemplateRecord } from "../src/types.js";
import { seedCompletedDag } from "./helpers/completed-dag-fixture.js";
import { buildPublishedTemplate, getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

type PromotableDag = Pick<AgentDagRecord, "dag_id" | "session_id" | "nodes" | "policy" | "updated_at" | "status">;

function definitionFixture(): DagDefinition {
  const base = buildPublishedTemplate();
  const agentNode = base.nodes[0];
  const template = buildPublishedTemplate({
    nodes: [
      { ...agentNode, id: "research", name: "Research", agent_id: "researcher", config: { ...agentNode.config, objective: "Research ACME Corp Q3 numbers" } },
      { ...agentNode, id: "approve", name: "Approve", type: "human_input", approval_kind: null, human_input_schema: { type: "object" }, config: { human_gate: { gate_type: "approval", prompt: "Approve the ACME findings?", input_schema: { type: "object" }, auto_resume: false, editable_paths: ["summary"] } } },
      { ...agentNode, id: "done", name: "Done", type: "end", config: {} },
    ],
    edges: [
      { from: "research", to: "approve", condition: null, label: null },
      { from: "approve", to: "done", condition: null, label: null },
    ],
  });
  return dagDefinitionFromWorkflowTemplate({ template: template as never, objective: "Summarize ACME Corp Q3" });
}

function dagFixture(definition: DagDefinition, overrides: Partial<PromotableDag> = {}): PromotableDag {
  return {
    dag_id: "dag_1",
    session_id: "session_1",
    status: "completed",
    updated_at: "2026-10-30T00:00:00.000Z",
    policy: { max_concurrency: 2 } as AgentDagRecord["policy"],
    nodes: definition.nodes.map((node) => ({
      node_id: node.node_id,
      definition_node_id: node.node_id,
      status: "completed",
      binding_snapshot: { agent_id: "researcher", agent_version: 3, model: "model-a", provider_connection_id: "private-conn" },
    })) as unknown as AgentDagRecord["nodes"],
    ...overrides,
  };
}

test("promotion keeps structure and drops mission-specific text", () => {
  resetTestRoot();
  const definition = definitionFixture();
  definition.nodes[0].acceptance_criteria = ["Reject client version 7 against server version 8."];
  definition.nodes[0].verification_steps = ["Verify the old order total is 3697 cents."];
  const request = buildTemplateRequestFromDag({ dag: dagFixture(definition), definition, proposalId: "proposal_1" });

  assert.deepEqual(request.nodes.map((node) => node.id), ["research", "approve", "done"]);
  assert.deepEqual(request.edges.map((edge) => [edge.from, edge.to]), [["research", "approve"], ["approve", "done"]]);
  assert.equal(request.nodes[0].agent_id, "researcher");
  assert.equal(request.nodes[0].agent_version, 3, "pins the version that actually ran");
  assert.equal(request.nodes[1].type, "human_input");
  assert.equal(request.nodes[1].approval_kind, null);
  assert.equal(request.nodes[2].agent_id, null);
  assert.equal(request.policy.max_parallel_nodes, 2);
  for (const node of request.nodes) {
    assert.equal(node.config.objective, undefined);
    assert.equal(node.config.acceptance_criteria, undefined);
    assert.equal(node.config.verification_steps, undefined);
  }
  const reused = dagDefinitionFromWorkflowTemplate({ template: { ...buildPublishedTemplate(), ...request } as WorkflowTemplateRecord,
    objective: "For this new order, equal versions 12 and 12 allow an update to version 13; compute 3815 cents." });
  assert.doesNotMatch(JSON.stringify(reused.nodes.map(node => ({ objective: node.objective, criteria: node.acceptance_criteria,
    verification: node.verification_steps }))), /client version 7|server version 8|3697/);
  assert.match(reused.nodes[0].objective, /versions 12 and 12/);
  assert.equal(JSON.stringify(request).includes("binding_id"), false, "no provider binding leaks into the template");
  assert.deepEqual(request.input_schema.required, ["objective"]);
  assert.deepEqual(request.metadata?.model_hints, { research: { model: "model-a" } }, "agent nodes only; the gate and end nodes run no model");
  assert.equal(JSON.stringify(request).includes("private-conn"), false, "connection ids stay out of a shareable template");
  for (const node of request.nodes) assert.equal((node.config as Record<string, unknown>).model_requirement, undefined, "hints never pin a node");
  assert.deepEqual((request.metadata?.promoted_from as Record<string, unknown>).proposal_id, "proposal_1");
});

test("a promoted template round-trips to the same topology and keeps the gate settings", () => {
  resetTestRoot();
  const definition = definitionFixture();
  const request = buildTemplateRequestFromDag({ dag: dagFixture(definition), definition });
  assert.doesNotThrow(() => assertTemplateRoundTrip(request, definition));

  const approve = request.nodes.find((node) => node.id === "approve")!;
  const gate = approve.config.human_gate as Record<string, unknown>;
  assert.equal(gate.prompt, "Approve the ACME findings?");
  assert.equal(gate.auto_resume, false);
  assert.deepEqual(gate.editable_paths, ["summary"]);
});

for (const explicitRole of [false, true]) test(`promotion preserves capability requirements with explicit role ${explicitRole}`, () => {
  resetTestRoot();
  const definition = definitionFixture();
  const source = definition.nodes[0];
  assert.ok(source.metadata.planner_node_role, "the planner inferred a descriptive stage role");
  if (explicitRole) {
    source.metadata.required_role = "security";
    source.agent_selector!.capability_tags = ["security"];
  }
  const request = buildTemplateRequestFromDag({ dag: dagFixture(definition), definition });
  const template = buildPublishedTemplate({ ...request }) as WorkflowTemplateRecord;
  const rebuilt = dagDefinitionFromWorkflowTemplate({ template, objective: "Review a new project" });
  assert.deepEqual(rebuilt.nodes[0].agent_selector?.capability_tags, source.agent_selector?.capability_tags,
    "saving a completed workflow must preserve its original capability requirements");
  assert.equal(request.nodes[0].config.planner_node_role, explicitRole ? "security" : undefined);
});

test("round-trip check rejects a template that no longer reproduces the DAG", () => {
  resetTestRoot();
  const definition = definitionFixture();
  const request = buildTemplateRequestFromDag({ dag: dagFixture(definition), definition });
  const broken = { ...request, edges: request.edges.slice(0, 1) };
  assert.throws(
    () => assertTemplateRoundTrip(broken, definition),
    (error: unknown) => error instanceof TemplatePromotionError && error.code === "template_roundtrip_mismatch",
  );
});

test("only a fully settled completed DAG is promotable", () => {
  const definition = definitionFixture();
  assert.doesNotThrow(() => assertDagPromotable(dagFixture(definition)));
  assert.throws(
    () => assertDagPromotable(dagFixture(definition, { status: "failed" })),
    (error: unknown) => error instanceof TemplatePromotionError && error.code === "dag_not_completed",
  );
  const withFailedNode = dagFixture(definition);
  withFailedNode.nodes = withFailedNode.nodes.map((node, index) => (index === 0 ? { ...node, status: "failed" } : node)) as AgentDagRecord["nodes"];
  assert.throws(
    () => assertDagPromotable(withFailedNode),
    (error: unknown) => error instanceof TemplatePromotionError && error.code === "dag_nodes_not_settled",
  );
});

test("a completed, confirmed DAG is promoted into a draft template through the real stores", () => {
  const { dag, proposal, workerBinding } = seedCompletedDag();

  assert.throws(
    () => promoteDagToTemplateDraft({ workspaceId: "default", dagId: dag.dag_id }),
    (error: unknown) => error instanceof TemplatePromotionError && error.code === "definition_not_found",
    "an unconfirmed proposal is not a verified process",
  );
  saveDagProposal({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id });

  const template = promoteDagToTemplateDraft({ workspaceId: "default", dagId: dag.dag_id, templateId: "acme-summary" });
  assert.equal(template.status, "draft");
  assert.equal(template.template_id, "acme-summary");
  assert.deepEqual(template.nodes.map((node) => [node.id, node.agent_id, node.agent_version]), [
    ["research", "promotion-worker", workerBinding.agent_version],
    ["write", "promotion-worker", workerBinding.agent_version],
  ]);
  assert.deepEqual(template.edges.map((edge) => [edge.from, edge.to]), [["research", "write"]]);
  assert.equal((template.metadata.promoted_from as Record<string, unknown>).dag_id, dag.dag_id);
  assert.equal(getTemplate("acme-summary")?.status, "draft");

  assert.throws(
    () => promoteDagToTemplateDraft({ workspaceId: "default", dagId: dag.dag_id, templateId: "acme-summary" }),
    /TEMPLATE_EXISTS/,
  );
  assert.throws(
    () => promoteDagToTemplateDraft({ workspaceId: "default", dagId: "missing" }),
    (error: unknown) => error instanceof TemplatePromotionError && error.code === "dag_not_found",
  );
});

test("reuse stats count only finished runs toward the success rate", () => {
  const run = (status: string, updated_at: string) => ({ dag_id: `dag_${updated_at}`, status, updated_at });
  assert.deepEqual(summarizeTemplateReuse("t", []), {
    template_id: "t", total_runs: 0, completed: 0, failed: 0, cancelled: 0, in_progress: 0, success_rate: null, last_run_at: null, trust: "probation",
  });
  const stats = summarizeTemplateReuse("t", [
    run("completed", "2026-10-01"), run("completed", "2026-10-03"), run("failed", "2026-10-02"), run("running", "2026-10-04"),
  ]);
  assert.equal(stats.total_runs, 4);
  assert.equal(stats.in_progress, 1, "a running DAG is neither success nor failure");
  assert.equal(stats.success_rate, 2 / 3);
  assert.equal(stats.last_run_at, "2026-10-04");
});

test("trust moves probation -> verified -> degraded from recent finished runs", () => {
  const runs = (statuses: string[]) => statuses.map((status, index) => ({ dag_id: `d${index}`, status, updated_at: `2026-10-${String(index + 1).padStart(2, "0")}` }));
  assert.equal(templateTrustFor(runs(["completed", "completed"])), "probation", "two clean runs are not enough evidence");
  assert.equal(templateTrustFor(runs(["completed", "completed", "completed"])), "verified");
  assert.equal(templateTrustFor(runs(["completed", "completed", "completed", "running"])), "verified", "unfinished runs are ignored");
  assert.equal(templateTrustFor(runs(["completed", "completed", "completed", "failed", "failed"])), "probation", "3 of 5 is neither verified nor degraded");
  assert.equal(templateTrustFor(runs(["completed", "completed", "completed", "failed", "failed", "failed"])), "degraded", "recent window is 2 of 5");
  assert.equal(templateTrustFor(runs(["failed", "failed", "failed", "completed", "completed", "completed", "completed", "completed"])), "verified", "old failures age out");
});

test("POST /api/templates/promote publishes by default, honours publish:false, and defers to governance", async () => {
  const { dag, proposal } = seedCompletedDag();
  saveDagProposal({ ...proposal, status: "confirmed", compiled_agent_dag_id: dag.dag_id });
  const server = await startTestServer();
  try {
    const url = `${server.baseUrl}/api/templates/promote`;
    const empty = await postJson(url, {});
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
    assert.equal((await postJson(url, { dag_id: "missing" })).status, 404);

    const draft = await postJson(url, { dag_id: dag.dag_id, template_id: "kept-as-draft", publish: false });
    assert.equal(draft.status, 201);
    assert.equal(draft.body.publish_status, "draft_requested");
    assert.equal(draft.body.status, "draft");

    const saved = await postJson(url, { dag_id: dag.dag_id, template_id: "saved-flow", name: "Saved flow" });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.publish_status, "published");
    assert.equal(saved.body.status, "published");
    assert.equal(getTemplate("saved-flow")?.status, "published", "usable in the template menu at once");

    assert.equal((await postJson(url, { dag_id: dag.dag_id, template_id: "saved-flow" })).status, 409);

    const stats = await getJson(`${server.baseUrl}/api/templates/saved-flow/reuse-stats`);
    assert.equal(stats.status, 200);
    assert.equal(stats.body.trust, "probation");
    assert.equal((await getJson(`${server.baseUrl}/api/templates/nope/reuse-stats`)).status, 404);

    const enforced = await postJson(`${server.baseUrl}/api/governance/policy`, { mode: "enforced", required_approvals: 1, allow_self_approval: false });
    assert.equal(enforced.status, 200, JSON.stringify(enforced.body));
    const governed = await postJson(url, { dag_id: dag.dag_id, template_id: "needs-review" });
    assert.equal(governed.status, 201);
    assert.equal(governed.body.publish_status, "governance_required");
    assert.equal(getTemplate("needs-review")?.status, "draft", "governance is skipped over, never bypassed");
  } finally {
    await server.close();
  }
});
