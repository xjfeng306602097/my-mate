import assert from "node:assert/strict";
import test from "node:test";

import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { evaluatePlannerQuality } from "../src/evaluation/planner-quality-evaluator.js";
import type { DagDefinition } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const intent = [
  "Use exactly five Agent nodes: Architect, Frontend, Core Implementer, Tester, and Technical Writer.",
  "Architect and Frontend run in parallel. Core Implementer depends on both Architect and Frontend. Tester depends on Core Implementer. Technical Writer depends on Core Implementer.",
  "Do not access the web, do not modify the Workspace, and do not use command tools.",
].join("\n");

function seedPlannerRegistry(): void {
  resetTestRoot();
  for (const [agentId, name, role, capabilities] of [
    ["architect", "Architect", "specialist", ["architecture"]],
    ["frontend", "Frontend", "worker", ["frontend"]],
    ["core", "Core Implementer", "worker", ["implementation"]],
    ["tester", "Tester", "specialist", ["test"]],
    ["writer", "Technical Writer", "worker", ["documentation"]],
  ] as const) {
    upsertAgentDefinition({
      agentId,
      name,
      description: `${name} production registry fixture`,
      createdBy: "planner-quality-evaluator-test",
      version: {
        role,
        capability_policy: { capability_tags: [...capabilities], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
        tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      },
    });
  }
}

function request() {
  return { intent, inputs: { goal: "Produce a verified competitor report" }, max_agent_nodes: 5 };
}

test("planner quality evaluator checks an actual production-rules draft", async () => {
  seedPlannerRegistry();
  const evaluation = await evaluatePlannerQuality({ request: request() });
  assert.equal(evaluation.passed, true, JSON.stringify(evaluation));
  assert.equal(evaluation.findings.filter((finding) => finding.id.startsWith("capability:")).length, 5);
});

test("planner quality evaluator rejects mutated generated plans", async () => {
  const mutations: Record<string, { expectedFinding: string; expectedDetail?: string; mutateDefinition: (definition: DagDefinition) => DagDefinition }> = {
    missing_task: { expectedFinding: "task.coverage", mutateDefinition: (definition: DagDefinition) => {
      const node = definition.nodes.find((item) => item.name === "Core Implementer")!;
      return { ...definition, nodes: definition.nodes.filter((item) => item.node_id !== node.node_id), edges: definition.edges.filter((edge) => edge.from_node_id !== node.node_id && edge.to_node_id !== node.node_id) };
    } },
    wrong_dependency: { expectedFinding: "dependency.topology", mutateDefinition: (definition: DagDefinition) => {
      const implementation = definition.nodes.find((item) => item.name === "Core Implementer")!;
      const architect = definition.nodes.find((item) => item.name === "Architect")!;
      return { ...definition, nodes: definition.nodes.map((item) => item.node_id === implementation.node_id ? { ...item, depends_on: item.depends_on.filter((id) => id !== architect.node_id) } : item), edges: definition.edges.filter((edge) => !(edge.from_node_id === architect.node_id && edge.to_node_id === implementation.node_id)) };
    } },
    serial_parallel_work: { expectedFinding: "parallelism", mutateDefinition: (definition: DagDefinition) => {
      const architect = definition.nodes.find((item) => item.name === "Architect")!;
      const frontend = definition.nodes.find((item) => item.name === "Frontend")!;
      return { ...definition, nodes: definition.nodes.map((item) => item.node_id === frontend.node_id ? { ...item, depends_on: [...item.depends_on, architect.node_id] } : item) };
    } },
    unsupported_capability: { expectedFinding: "capability:", expectedDetail: "workspace_run_command", mutateDefinition: (definition: DagDefinition) => ({
      ...definition,
      nodes: definition.nodes.map((item) => item.name === "Technical Writer" ? { ...item, allowed_tools: [...item.allowed_tools, "workspace_run_command"] } : item),
    }) },
    unassigned_executable: { expectedFinding: "capability:", expectedDetail: "No Agent is assigned", mutateDefinition: (definition: DagDefinition) => ({
      ...definition,
      nodes: definition.nodes.map((item) => item.name === "Core Implementer" ? { ...item, agent_selector: null } : item),
    }) },
  };
  for (const [name, mutation] of Object.entries(mutations)) {
    seedPlannerRegistry();
    const evaluation = await evaluatePlannerQuality({ request: request(), mutateDefinition: mutation.mutateDefinition });
    assert.equal(evaluation.passed, false, `${name}: ${JSON.stringify(evaluation)}`);
    const targeted = evaluation.findings.find((finding) => mutation.expectedFinding.endsWith(":")
      ? finding.id.startsWith(mutation.expectedFinding) && (!mutation.expectedDetail || finding.detail.includes(mutation.expectedDetail))
      : finding.id === mutation.expectedFinding);
    assert.equal(targeted?.passed, false, `${name} did not fail ${mutation.expectedFinding}`);
  }
});

test("planner quality evaluator treats denied tools as unavailable even when also allowed", async () => {
  seedPlannerRegistry();
  upsertAgentDefinition({
    agentId: "writer",
    name: "Technical Writer",
    description: "Technical Writer production registry fixture",
    createdBy: "planner-quality-evaluator-test",
    version: {
      role: "worker",
      capability_policy: { capability_tags: ["documentation"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: ["workspace_read_text"], max_tool_rounds: 4 },
    },
  });
  const evaluation = await evaluatePlannerQuality({ request: request() });
  const finding = evaluation.findings.find((item) => item.id.startsWith("capability:") && item.detail.includes("denied_tools=workspace_read_text"));
  assert.equal(finding?.passed, false, JSON.stringify(evaluation));
});

test("planner quality evaluator marks non-explicit conformance as skipped", async () => {
  seedPlannerRegistry();
  const evaluation = await evaluatePlannerQuality({ request: { intent: "Prepare a report", inputs: {}, max_agent_nodes: 1 } });
  assert.deepEqual(evaluation.findings.find((finding) => finding.id === "intent.conformance"), {
    id: "intent.conformance",
    passed: false,
    detail: "No explicit contractual intent was supplied; conformance was not evaluated.",
  });
});

// These fixtures exercise deterministic rule_based_v1 behavior and the real
// compiler/registry boundary. They are not a benchmark of model reasoning.
