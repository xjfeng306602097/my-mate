import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { getAgentDag, getAgentTask, listAgentResults } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { createSession, getSession } from "../src/session-store.js";
import type { DagDefinition, DagDefinitionNode, DagProposalRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const node = (nodeId: string, agentId: string, role: "worker" | "reviewer", dependsOn: string[] = [], reviewerNodeId: string | null = null): DagDefinitionNode => ({
  node_id: nodeId,
  name: nodeId,
  kind: role === "reviewer" ? "reviewer" : "agent_task",
  objective: `Complete ${nodeId}.`,
  agent_selector: { agent_id: agentId, agent_version: null, role, capability_tags: [] },
  depends_on: dependsOn,
  join_policy: "all",
  join_quorum: null,
  condition: null,
  state_input: {},
  state_output: [],
  human_gate: null,
  loop: null,
  retry_policy: { max_attempts: 1, backoff_seconds: 0 },
  allowed_tools: [],
  allowed_skills: [],
  input_contract: {},
  output_contract: {},
  autonomy_mode: "assisted",
  max_tool_rounds: null,
  max_runtime_seconds: null,
  reviewer_node_id: reviewerNodeId,
  metadata: {},
});

function proposal(sessionId: string): DagProposalRecord {
  const timestamp = new Date().toISOString();
  const definition: DagDefinition = {
    schema_version: 1,
    definition_id: "review-coverage-definition",
    revision: 1,
    source: { kind: "manual", template_id: null, message_id: null },
    title: "Reviewer coverage",
    objective: "Review the independent worker results and their synthesis.",
    nodes: [
      node("worker-a", "coverage-worker", "worker", [], "reviewer"),
      node("worker-b", "coverage-worker", "worker", [], "reviewer"),
      node("synthesis", "coverage-worker", "worker", ["worker-a", "worker-b"]),
      node("reviewer", "coverage-reviewer", "reviewer", ["synthesis"]),
    ],
    edges: [],
    state_schema: {},
    initial_state: {},
    policy: { max_concurrency: 2, max_delegation_depth: 2 },
    metadata: {},
    created_at: timestamp,
  };
  return {
    protocol_version: 1,
    proposal_id: "review-coverage-proposal",
    mission_id: "review-coverage-mission",
    session_id: sessionId,
    orchestrator_agent_id: "coverage-main",
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed",
    title: definition.title,
    summary: definition.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: "coverage-main", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dag_draft: {},
    route_compare: null,
    assignments: [],
    orchestration_decision: null,
    dag_definition: definition,
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [],
    checklist: [],
    metadata: {},
    created_at: timestamp,
    updated_at: timestamp,
    confirmed_at: timestamp,
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
  };
}

test("compiled reviewer binds explicitly assigned upstream worker results through synthesis", async () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "coverage-provider", name: "Coverage provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["coverage-model"], default_model: "coverage-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "coverage-model" });
  for (const [agentId, role] of [["coverage-main", "orchestrator"], ["coverage-worker", "worker"], ["coverage-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: {
        role,
        model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "coverage-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
  const session = createSession({ title: "Reviewer coverage", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal: proposal(session.session_id), orchestratorBinding: main, createdBy: "test" });
  const runtime = Object.fromEntries(dag.nodes.map((item) => [item.definition_node_id!, item]));
  const reviewer = runtime.reviewer!;
  const reviewedTaskIds = getAgentTask("default", reviewer.task_id)!.context.review_task_ids as string[];
  assert.deepEqual(new Set(reviewedTaskIds), new Set([runtime["worker-a"]!.task_id, runtime["worker-b"]!.task_id, runtime.synthesis!.task_id]));

  let reviewerPrompt = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id);
    if (taskId === reviewer.task_id) reviewerPrompt = input.content || "";
    const text = taskId === reviewer.task_id
      ? '{"verdict":"accepted","criteria":[{"name":"coverage","passed":true,"detail":"All bound results were reviewed."}],"issues":[],"required_revisions":[]}'
      : JSON.stringify({ task_id: taskId, complete: true });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  for (const definitionNodeId of ["worker-a", "worker-b", "synthesis"]) {
    const runtimeNode = completed.nodes.find((item) => item.definition_node_id === definitionNodeId)!;
    assert.equal(listAgentResults(runtimeNode.task_id).at(-1)?.verification.status, "verified");
  }
  assert.deepEqual(
    Object.keys((completed.nodes.find((item) => item.definition_node_id === "reviewer")?.metadata.review_result_bindings || {}) as Record<string, unknown>).sort(),
    [...reviewedTaskIds].sort(),
  );
  const evidence = JSON.parse(reviewerPrompt.split("Upstream execution evidence (durable Control Plane records, not model claims):\n")[1]!.split("\n\nEvidence stage:")[0]!);
  assert.deepEqual(
    new Set(evidence.review_targets.dependencies.map((dependency: { result_binding: { producer_task_id: string } }) => dependency.result_binding.producer_task_id)),
    new Set(reviewedTaskIds),
  );
});

test("compile rejects reviewer assignments that are missing, non-reviewer, or not downstream", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({
    connection_id: "coverage-invalid-provider", name: "Coverage invalid provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible",
    base_url: "https://provider.example", models: ["coverage-model"], default_model: "coverage-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "coverage-model" });
  for (const [agentId, role] of [["coverage-main", "orchestrator"], ["coverage-worker", "worker"], ["coverage-reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId, name: agentId, createdBy: "test",
      version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "coverage-model", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } },
    });
  }
  const main = createAgentBindingSnapshot({ agentId: "coverage-main" });
  const session = createSession({ title: "Reviewer assignment validation", provider_connection_id: main.provider_connection_id, model: main.model });
  const cases = [
    { reviewerNodeId: "missing", dependencies: ["worker"] },
    { reviewerNodeId: "worker", dependencies: ["worker"] },
    { reviewerNodeId: "reviewer", dependencies: ["other"] },
  ];
  for (const testCase of cases) {
    const draft = proposal(session.session_id);
    draft.dag_definition!.nodes = [
      node("worker", "coverage-worker", "worker", [], testCase.reviewerNodeId),
      node("other", "coverage-worker", "worker"),
      node("reviewer", "coverage-reviewer", "reviewer", testCase.dependencies),
    ];
    assert.throws(
      () => compileDagProposalToAgentDag({ workspaceId: "default", proposal: draft, orchestratorBinding: main, createdBy: "test" }),
      (error: unknown) => (error as { code?: string }).code === "agent_reviewer_assignment_invalid",
    );
  }
});
