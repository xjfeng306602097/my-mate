import assert from "node:assert/strict";
import test from "node:test";
import { resolveExplicitDagIntentTopology } from "../src/dag-intent-topology.js";
import { buildProposalAgentRequirements } from "../src/dag-proposal-store.js";
import { generateDagDraft } from "../src/planner/index.js";
import { dagDefinitionFromPlannerDraft, evaluateExplicitDagIntentConformance, inferExplicitDagNodeCount } from "../src/orchestration-protocol.js";
import type { DagDefinition } from "../src/types.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

function seedRoleAgent(profileId: string, name: string, roles: string[]): void {
  seedAgentProfile({
    profile_id: profileId,
    name,
    description: `${name} for explicit DAG regression`,
    default_skills: [],
    allowed_tools: [
      "workspace_read_text",
      "workspace_search",
      "web_search",
      "workspace_apply_operations",
      "workspace_run_command",
    ],
    policy_tags: roles,
  });
}

test("asking the planner to choose dependencies does not prescribe an explicit edge", () => {
  const nodes = [{ node_id: "analysis", name: "分析" }, { node_id: "review", name: "复核" }];
  const instruction = "自行决定如何拆解、依赖关系和分工，不要把计划节点当作执行证据。";
  const autonomous = resolveExplicitDagIntentTopology(instruction, nodes);
  assert.equal(autonomous.required, false);
  assert.deepEqual(autonomous.gaps, []);
  const constrained = resolveExplicitDagIntentTopology(instruction + "复核 依赖 分析。", nodes);
  assert.equal(constrained.required, true);
  assert.deepEqual(constrained.edges, [{ from_node_id: "analysis", to_node_id: "review" }]);
  assert.deepEqual(constrained.gaps, []);
});

test("explicit topology parser resolves named dependencies, role groups, and parallel work", () => {
  const nodes = [
    { node_id: "research-a", name: "Research A", role: "research" },
    { node_id: "research-b", name: "Research B", role: "research" },
    { node_id: "analyst", name: "Analyst", role: "analyst" },
    { node_id: "writer", name: "Writer", role: "documentation" },
    { node_id: "reviewer", name: "Reviewer", role: "review" },
  ];
  const result = resolveExplicitDagIntentTopology([
    "Research A and Research B run in parallel.",
    "Analyst depends on both researchers.",
    "Writer depends on Analyst.",
    "Reviewer depends on Writer.",
  ].join(" "), nodes);
  assert.deepEqual(new Set(result.edges.map((edge) => `${edge.from_node_id}->${edge.to_node_id}`)), new Set([
    "research-a->analyst",
    "research-b->analyst",
    "analyst->writer",
    "writer->reviewer",
  ]));
  assert.deepEqual(result.parallel_pairs, [["research-a", "research-b"]]);
  assert.deepEqual(new Set(result.mentioned_node_ids), new Set(nodes.map((node) => node.node_id)));
  assert.deepEqual(result.gaps, []);
});

test("explicit topology parser resolves stable node IDs even when display names differ", () => {
  const nodes = [
    { node_id: "research", name: "Architecture Research", role: "worker" },
    { node_id: "backend", name: "Backend Risk Review", role: "specialist" },
    { node_id: "final_end", name: "Acceptance review complete", role: "orchestrator" },
  ];
  const result = resolveExplicitDagIntentTopology([
    "research -> backend",
    "backend -> final_end",
  ].join("\n"), nodes);
  assert.deepEqual(new Set(result.edges.map((edge) => `${edge.from_node_id}->${edge.to_node_id}`)), new Set([
    "research->backend",
    "backend->final_end",
  ]));
  assert.deepEqual(result.gaps, []);
});

test("conformance treats an explicit total node count as including explicit End nodes", () => {
  const objective = [
    "Use exactly seven nodes.",
    "1. decision: kind=agent_task.",
    "2. fast_path: kind=agent_task.",
    "3. approval_gate: kind=human_gate.",
    "4. specialist_decision: kind=agent_task.",
    "5. remediation: kind=agent_task.",
    "6. direct_end: kind=end.",
    "7. final_end: kind=end.",
  ].join("\n");
  const definition = {
    nodes: [
      ["decision", "agent_task"],
      ["fast_path", "agent_task"],
      ["approval_gate", "human_gate"],
      ["specialist_decision", "agent_task"],
      ["remediation", "agent_task"],
      ["direct_end", "end"],
      ["final_end", "end"],
    ].map(([node_id, kind]) => ({
      node_id,
      name: node_id,
      kind,
      agent_selector: null,
      depends_on: [],
      allowed_tools: [],
      metadata: {},
    })),
    edges: [],
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(result.expected_node_count, 7);
  assert.equal(result.actual_node_count, 5);
  assert.deepEqual(result.gaps, []);
});

test("conformance resolves an explicit Edge that terminates at an End node", () => {
  const objective = [
    "Use exactly two nodes.",
    "1. work: kind=agent_task.",
    "2. done: kind=end.",
    "- work / success -> done / input",
  ].join("\n");
  const definition = {
    nodes: [
      { node_id: "work", name: "work", kind: "agent_task", agent_selector: null, depends_on: [], allowed_tools: [], metadata: {} },
      { node_id: "done", name: "done", kind: "end", agent_selector: null, depends_on: ["work"], allowed_tools: [], metadata: {} },
    ],
    edges: [{ from_node_id: "work", to_node_id: "done" }],
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("R12 prompt preserves five Agents, explicit topology, and deny-all permission intent", async () => {
  resetTestRoot();
  seedRoleAgent("research-a", "Research A", ["research"]);
  seedRoleAgent("research-b", "Research B", ["research"]);
  seedRoleAgent("analyst", "Analyst", ["analysis"]);
  seedRoleAgent("writer", "Writer", ["documentation"]);
  seedRoleAgent("reviewer", "Reviewer", ["review"]);
  const intent = [
    "Use exactly five Agent nodes: Research A, Research B, Analyst, Writer, and Reviewer.",
    "Research A and Research B run in parallel. Analyst depends on both researchers. Writer depends on Analyst. Reviewer depends on Writer.",
    "Do not access the web, do not modify the Workspace, and do not use command tools.",
  ].join("\n");
  const draft = await generateDagDraft({
    intent,
    inputs: { goal: "Produce a verified competitor report" },
    max_agent_nodes: 5,
  }, { minimumAgentNodes: 5 });
  assert.equal(draft.draft_template.metadata?.planner_dag_shape, "explicit_dependency_graph");
  assert.equal(draft.registry_recommendations.length, 5);
  assert.equal(draft.registry_recommendations.every((item) => item.allowed_tools.every((tool) =>
    !["web_search", "workspace_apply_operations", "workspace_run_command"].includes(tool)
  )), true);
  const idByName = new Map(draft.draft_template.nodes.map((node) => [node.name, node.id]));
  const edges = new Set(draft.draft_template.edges.map((edge) => `${edge.from}->${edge.to}`));
  assert.equal(edges.has(`${idByName.get("Research A")}->${idByName.get("Analyst")}`), true);
  assert.equal(edges.has(`${idByName.get("Research B")}->${idByName.get("Analyst")}`), true);
  assert.equal(edges.has(`${idByName.get("Analyst")}->${idByName.get("Writer")}`), true);
  assert.equal(edges.has(`${idByName.get("Writer")}->${idByName.get("Reviewer")}`), true);
  assert.equal(edges.has(`${idByName.get("Reviewer")}->node_end`), true);

  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments: draft.registry_recommendations.map((item) => ({
      node_id: item.node_id,
      node_name: item.node_name,
      agent_id: item.agent_id,
      provider: null,
      model: null,
      allowed_tools: item.allowed_tools,
      allowed_skills: item.skill_ids,
      input_context: null,
      output_contract: null,
      metadata: { required_role: item.evidence?.required_role || null },
    })),
    missionSpec: null,
    sourceKind: "model",
    title: "R12 regression",
    objective: intent,
  });
  assert.equal(evaluateExplicitDagIntentConformance({ objective: intent, definition }).status, "passed");
});

test("R15 prompt compiles architecture fanout and downstream joins", async () => {
  resetTestRoot();
  seedRoleAgent("architect", "Architect", ["architecture"]);
  seedRoleAgent("frontend", "Frontend", ["frontend"]);
  seedRoleAgent("core", "Core Implementer", ["implementation"]);
  seedRoleAgent("tester", "Tester", ["test"]);
  seedRoleAgent("writer", "Technical Writer", ["documentation"]);
  seedRoleAgent("reviewer", "Reviewer", ["review"]);
  const intent = [
    "Use exactly six Agent roles: Architect, Frontend, Core Implementer, Tester, Technical Writer, and Reviewer.",
    "Frontend and Core Implementer run in parallel after Architect.",
    "Tester depends on both implementation nodes. Technical Writer depends on Core Implementer.",
    "Reviewer depends on Tester and Technical Writer.",
  ].join("\n");
  const draft = await generateDagDraft({ intent, inputs: { goal: "Build a release-ready application" }, max_agent_nodes: 6 }, { minimumAgentNodes: 6 });
  assert.equal(draft.draft_template.metadata?.planner_dag_shape, "explicit_dependency_graph");
  const idByName = new Map(draft.draft_template.nodes.map((node) => [node.name, node.id]));
  const edges = new Set(draft.draft_template.edges.map((edge) => `${edge.from}->${edge.to}`));
  for (const expected of [
    ["Architect", "Frontend"],
    ["Architect", "Core Implementer"],
    ["Frontend", "Tester"],
    ["Core Implementer", "Tester"],
    ["Core Implementer", "Technical Writer"],
    ["Tester", "Reviewer"],
    ["Technical Writer", "Reviewer"],
  ]) assert.equal(edges.has(`${idByName.get(expected[0]!)}->${idByName.get(expected[1]!)}`), true, expected.join(" -> "));

  const assignments = draft.registry_recommendations.map((item) => ({
    node_id: item.node_id,
    node_name: item.node_name,
    agent_id: item.agent_id,
    provider: null,
    model: null,
    allowed_tools: item.allowed_tools,
    allowed_skills: item.skill_ids,
    input_context: null,
    output_contract: null,
    metadata: { required_role: item.evidence?.required_role || null, capability_tags: item.evidence?.required_role ? [item.evidence.required_role] : [] },
  }));
  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: draft as unknown as Record<string, unknown>,
    assignments,
    missionSpec: null,
    sourceKind: "model",
    title: "R15 regression",
    objective: intent,
  });
  const requirements = buildProposalAgentRequirements({ definition, assignments });
  const architectRequirement = requirements.find((item) => item.node_id === idByName.get("Architect"));
  const implementationRequirement = requirements.find((item) => item.node_id === idByName.get("Core Implementer"));
  assert.deepEqual(architectRequirement?.capability_tags, ["architecture"]);
  assert.deepEqual(implementationRequirement?.capability_tags, ["implementation"]);
});

test("conformance rejects an equal-size graph that rewrites an explicit dependency", () => {
  const objective = "Research A and Research B run in parallel. Analyst depends on both researchers. Writer depends on Analyst. Reviewer depends on Writer.";
  const nodes = [
    { node_id: "research-a", name: "Research A", role: "research" },
    { node_id: "research-b", name: "Research B", role: "research" },
    { node_id: "analyst", name: "Analyst", role: "analyst" },
    { node_id: "writer", name: "Writer", role: "documentation" },
    { node_id: "reviewer", name: "Reviewer", role: "review" },
  ];
  const definition = {
    definition_id: "rewritten",
    schema_version: 1 as const,
    revision: 1,
    title: "Rewritten",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: nodes.map((node) => ({
      node_id: node.node_id,
      name: node.name,
      kind: "agent_task" as const,
      objective: node.name,
      agent_selector: { agent_id: node.node_id, agent_version: null, role: "worker" as const, capability_tags: [] },
      depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
      allowed_skills: [], allowed_tools: [], input_contract: { type: "object", properties: {}, required: [] },
      output_contract: { type: "object", properties: {}, required: [] }, acceptance_criteria: [], verification_steps: [],
      retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
      max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null,
      metadata: { planner_node_role: node.role },
    })),
    edges: [
      { edge_id: "a", from_node_id: "research-a", to_node_id: "analyst", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "b", from_node_id: "research-b", to_node_id: "analyst", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "wrong", from_node_id: "analyst", to_node_id: "reviewer", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "wrong-2", from_node_id: "reviewer", to_node_id: "writer", from_port: "success", to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
    ],
    initial_state: {}, state_schema: { type: "object", properties: {} }, policy: {},
    metadata: {}, created_at: new Date().toISOString(),
  };
  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("analyst -> writer")));
});

test("Chinese minimum node count and explicit file deliverables block compressed proposals", () => {
  const objective = "DAG 至少含四个清晰节点，并明确产出 README.md 和 test-checklist.md。";
  const definition = {
    definition_id: "minimum-deliverables",
    schema_version: 1 as const,
    revision: 1,
    title: "Compressed",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: ["plan", "test"].map((nodeId) => ({
      node_id: nodeId,
      name: nodeId,
      kind: "agent_task" as const,
      objective: nodeId,
      agent_selector: { agent_id: null, agent_version: null, role: "worker" as const, capability_tags: [] },
      depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
      allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: { expected_artifacts: nodeId === "plan" ? ["README.md"] : [] },
      acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
      max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
    })),
    edges: [], initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  };
  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "failed");
  assert.equal(result.expected_node_count, 4);
  assert.deepEqual(result.required_artifacts, ["README.md", "test-checklist.md"]);
  assert.deepEqual(result.missing_artifacts, ["test-checklist.md"]);
  assert.ok(result.gaps.some((gap) => gap.includes("at least 4")));
});

test("conformance accepts Windows artifact paths and broad parallel Agent instructions", () => {
  const objective = [
    "Build the Web applications with Node.js and Express.",
    "Deliver C:\\project\\my-mate\\e2e-output\\09-team-knowledge-base\\README.md and DESIGN-TEARDOWN.md.",
    "Run all four independent branches concurrently using multiple published gpt-5.6-terra agents in parallel.",
  ].join(" ");
  const agentNodes = ["knowledge", "resume", "research", "design"].map((nodeId, index) => ({
    node_id: nodeId,
    name: nodeId,
    kind: "agent_task" as const,
    objective: nodeId,
    agent_selector: { agent_id: `terra-${nodeId}`, agent_version: null, role: "specialist" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {},
    output_contract: {
      expected_artifacts: index === 0
        ? ["C:\\project\\my-mate\\e2e-output\\09-team-knowledge-base\\README.md"]
        : index === 3
          ? ["C:\\project\\my-mate\\e2e-output\\12-saas-design-recreation\\DESIGN-TEARDOWN.md"]
          : [],
    },
    acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const definition = {
    definition_id: "parallel-delivery",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel delivery",
    objective,
    source: { kind: "template" as const, template_id: "parallel-delivery", message_id: null },
    nodes: [
      ...agentNodes,
      {
        node_id: "done", name: "done", kind: "end" as const, objective: "done", agent_selector: null,
        depends_on: agentNodes.map((node) => node.node_id), join_policy: "all" as const, join_quorum: null, condition: null,
        state_input: {}, state_output: [], human_gate: null, allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {},
        acceptance_criteria: [], verification_steps: [], retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
        max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
      },
    ],
    edges: agentNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: "done",
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const topology = resolveExplicitDagIntentTopology(objective, definition.nodes.map((node) => ({
    node_id: node.node_id,
    name: node.name,
    role: node.agent_selector?.role || null,
    agent_id: node.agent_selector?.agent_id || null,
  })));
  assert.equal(topology.parallel_pairs.length, 6);
  assert.deepEqual(topology.gaps, []);

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(result.expected_node_count, 4);
  assert.deepEqual(result.required_artifacts, [
    "C:/project/my-mate/e2e-output/09-team-knowledge-base/README.md",
    "DESIGN-TEARDOWN.md",
  ]);
  assert.deepEqual(result.missing_artifacts, []);
});

test("counted parallel research followed by comparison requires an all-join synthesis node", () => {
  const objective = "并行开3个agent同时调研国内外不同的儿童绘本app，全部完成后汇总对比优劣点。";
  const researchNodes = ["domestic", "international", "specialist"].map((nodeId) => ({
    node_id: nodeId,
    name: `${nodeId} research`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} products`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const definition = {
    definition_id: "parallel-without-synthesis",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: researchNodes,
    edges: [], initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.required, true);
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("all-join synthesis")));
});

test("counted parallel research passes with sibling roots and one all-join synthesis node", () => {
  const objective = "Run 3 agents in parallel, wait for all results, then synthesize a comparison report.";
  const researchNodes = ["domestic", "international", "specialist"].map((nodeId) => ({
    node_id: nodeId,
    name: `${nodeId} research`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} products`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const synthesis = {
    ...researchNodes[0]!,
    node_id: "synthesis",
    name: "Comparison report synthesis",
    objective: "Synthesize every research result into the final comparison report.",
    agent_selector: { agent_id: "synthesis-agent", agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: researchNodes.map((node) => node.node_id),
    join_policy: "all" as const,
  };
  const definition = {
    definition_id: "parallel-with-synthesis",
    schema_version: 1 as const,
    revision: 1,
    title: "Parallel research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [...researchNodes, synthesis],
    edges: researchNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: synthesis.node_id,
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("independent branches describe fan-out roots rather than the total executable node count", () => {
  const objective = [
    "Research this task with two independent branches, then synthesize both results.",
    "The reviewer must reject the first deterministic draft, rework it once, then accept the revised result.",
  ].join(" ");
  const worker = (node_id: string) => ({
    node_id,
    name: node_id,
    kind: "agent_task" as const,
    objective: `Complete ${node_id}.`,
    agent_selector: null,
    depends_on: [],
    join_policy: "all" as const,
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    allowed_skills: [],
    allowed_tools: [],
    input_contract: {},
    output_contract: {},
    acceptance_criteria: [],
    verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    autonomy_mode: "assisted" as const,
    max_tool_rounds: null,
    max_runtime_seconds: null,
    reviewer_node_id: null,
    metadata: {},
  });
  const workerA = worker("worker_a");
  const workerB = worker("worker_b");
  const synthesis = { ...worker("synthesis"), name: "Synthesis", objective: "Synthesize both branch results.", depends_on: [workerA.node_id, workerB.node_id] };
  const reviewer = { ...worker("reviewer"), name: "Reviewer", kind: "reviewer" as const, objective: "Review the synthesized result.", depends_on: [synthesis.node_id] };
  const definition = {
    definition_id: "two-branch-review",
    schema_version: 1 as const,
    revision: 1,
    title: "Two branch review",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [workerA, workerB, synthesis, reviewer, { ...worker("end"), kind: "end" as const, agent_selector: null, depends_on: [reviewer.node_id] }],
    edges: [
      { edge_id: "worker-a-synthesis", from_node_id: workerA.node_id, from_port: "success", to_node_id: synthesis.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
      { edge_id: "worker-b-synthesis", from_node_id: workerB.node_id, from_port: "success", to_node_id: synthesis.node_id, to_port: "input", condition: null, label: null, priority: 1, metadata: {} },
      { edge_id: "synthesis-reviewer", from_node_id: synthesis.node_id, from_port: "success", to_node_id: reviewer.node_id, to_port: "input", condition: null, label: null, priority: 2, metadata: {} },
      { edge_id: "reviewer-end", from_node_id: reviewer.node_id, from_port: "success", to_node_id: "end", to_port: "input", condition: null, label: null, priority: 3, metadata: {} },
    ],
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.status, "passed");
  assert.equal(inferExplicitDagNodeCount(objective), null);
  assert.equal(result.expected_node_count, null);
  assert.equal(result.actual_node_count, 4);
  assert.deepEqual(result.gaps, []);

  const exactNodeObjective = `Use exactly two nodes. ${objective}`;
  const exactNodeResult = evaluateExplicitDagIntentConformance({ objective: exactNodeObjective, definition });
  assert.equal(inferExplicitDagNodeCount(exactNodeObjective), 2);
  assert.equal(exactNodeResult.status, "failed");
  assert.match(exactNodeResult.gaps.join("\n"), /Expected 2 executable nodes/);
});

test("count-before-parallel Chinese fan-out recognizes a separately assigned synthesis Agent", () => {
  const objective = "请安排4个Agent并行调研广州、北京、上海、深圳的工资数据，另安排一个汇总Agent等待四城结果。";
  const researchNodes = ["guangzhou", "beijing", "shanghai", "shenzhen"].map((nodeId) => ({
    node_id: `research_${nodeId}`,
    name: `Research ${nodeId}`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} salary data`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const synthesis = {
    ...researchNodes[0]!,
    node_id: "aggregate_comparison",
    name: "Aggregate comparison",
    objective: "汇总四城结果并生成比较报告",
    agent_selector: { agent_id: "aggregate-agent", agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: researchNodes.map((node) => node.node_id),
    join_policy: "all" as const,
  };
  const definition = {
    definition_id: "salary-research-fanout",
    schema_version: 1 as const,
    revision: 1,
    title: "Salary research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes: [...researchNodes, synthesis],
    edges: researchNodes.map((node, index) => ({
      edge_id: `edge-${index}`,
      from_node_id: node.node_id,
      to_node_id: synthesis.node_id,
      from_port: "success",
      to_port: "input",
      condition: null,
      label: null,
      priority: index,
      metadata: {},
    })),
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  } as unknown as DagDefinition;

  const result = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.equal(result.required, true);
  assert.equal(result.status, "passed");
  assert.deepEqual(result.gaps, []);
});

test("count-before-parallel Chinese syntax still rejects a missing all-join synthesis node", () => {
  const objective = "请安排4个Agent并行调研广州、北京、上海、深圳的工资数据，另安排一个汇总Agent等待四城结果。";
  const nodes = ["guangzhou", "beijing", "shanghai", "shenzhen"].map((nodeId) => ({
    node_id: `research_${nodeId}`,
    name: `Research ${nodeId}`,
    kind: "agent_task" as const,
    objective: `Research ${nodeId} salary data`,
    agent_selector: { agent_id: `${nodeId}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on: [], join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  }));
  const result = evaluateExplicitDagIntentConformance({
    objective,
    definition: {
      definition_id: "salary-research-without-join",
      schema_version: 1 as const,
      revision: 1,
      title: "Salary research",
      objective,
      source: { kind: "model" as const, template_id: null, message_id: null },
      nodes,
      edges: [],
      initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
    } as unknown as DagDefinition,
  });
  assert.equal(result.required, true);
  assert.equal(result.status, "failed");
  assert.ok(result.gaps.some((gap) => gap.includes("all-join synthesis")));
  assert.deepEqual(result.gaps.filter((gap) => gap.includes("Unsupported explicit topology")), []);
});

test("an unreadable topology sentence is a reviewer note when the plan has that structure (docs/146 U-04)", () => {
  const objective = "\u7528\u5de5\u4f5c\u6d41\u5e76\u884c\u8c03\u7814 Alpha \u548c Beta \u7684\u5b9a\u4ef7\uff0c\u6700\u540e\u6c47\u603b\u3002";
  const node = (node_id: string, depends_on: string[] = []) => ({
    node_id,
    name: node_id,
    kind: "agent_task" as const,
    objective: node_id,
    agent_selector: { agent_id: `${node_id}-agent`, agent_version: null, role: "worker" as const, capability_tags: [] },
    depends_on, join_policy: "all" as const, join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    allowed_skills: [], allowed_tools: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [],
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, autonomy_mode: "assisted" as const,
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  });
  const definition = (nodes: ReturnType<typeof node>[]) => ({
    schema_version: 1,
    revision: 1,
    title: "Pricing research",
    objective,
    source: { kind: "model" as const, template_id: null, message_id: null },
    nodes,
    edges: [],
    initial_state: {}, state_schema: {}, policy: {}, metadata: {}, created_at: new Date().toISOString(),
  }) as unknown as DagDefinition;

  const parallelPlan = evaluateExplicitDagIntentConformance({
    objective,
    definition: definition([node("alpha"), node("beta"), node("summary", ["alpha", "beta"])]),
  });
  assert.equal(parallelPlan.required, true);
  assert.equal(parallelPlan.status, "passed", parallelPlan.gaps.join("\n"));
  assert.equal(parallelPlan.warnings.length, 1);
  assert.match(parallelPlan.warnings[0]!, /^Unsupported explicit topology statement: /u);

  const serialPlan = evaluateExplicitDagIntentConformance({
    objective,
    definition: definition([node("alpha")]),
  });
  assert.equal(serialPlan.status, "failed");
  assert.match(serialPlan.gaps.join("\n"), /asks for parallel work/u);
  assert.deepEqual(serialPlan.warnings, []);
});
