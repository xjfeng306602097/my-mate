import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRuntimeNodeDefinitionIdentity,
  runtimeNodeDefinitionIdentity,
  runtimeNodeStatePath,
} from "../src/dag-definition-runtime-adapter.js";
import type { AgentDagNode, DagDefinitionNode } from "../src/types.js";

function runtimeNode(): AgentDagNode {
  return {
    node_id: "node_generated_1",
    name: "Build",
    task_id: "task_1",
    binding_snapshot: {} as AgentDagNode["binding_snapshot"],
    role: "worker",
    kind: "agent_task",
    depends_on: [],
    join_policy: "all",
    join_quorum: null,
    condition: null,
    state_input: {},
    state_output: [],
    human_gate: null,
    loop: null,
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    status: "queued",
    reviewer_node_id: null,
    metadata: { existing: true },
  };
}

const definitionNode = { node_id: "build", kind: "agent_task" } as DagDefinitionNode;

test("runtime nodes retain explicit canonical definition identity", () => {
  const node = runtimeNode();
  applyRuntimeNodeDefinitionIdentity(node, definitionNode);

  assert.equal(node.definition_node_id, "build");
  assert.equal(node.definition_node_kind, "agent_task");
  assert.deepEqual(runtimeNodeDefinitionIdentity(node), {
    definition_node_id: "build",
    definition_node_kind: "agent_task",
  });
  assert.equal(node.metadata.existing, true);
  assert.equal(node.metadata.definition_node_id, "build");
});

test("legacy runtime nodes keep metadata and fanout fallbacks", () => {
  const legacy = { ...runtimeNode(), metadata: { definition_node_id: "review" } };
  assert.equal(runtimeNodeDefinitionIdentity(legacy).definition_node_id, "review");

  const fanout = { ...runtimeNode(), node_id: "build__fanout_2", metadata: {} };
  assert.equal(runtimeNodeDefinitionIdentity(fanout).definition_node_id, "build");
});

test("definition state paths resolve unique runtime identities without copying outputs", () => {
  const node = runtimeNode();
  applyRuntimeNodeDefinitionIdentity(node, definitionNode);
  const dag = { nodes: [node] };
  assert.equal(runtimeNodeStatePath(dag, "nodes.build.output.decision"), "nodes.node_generated_1.output.decision");
  assert.equal(runtimeNodeStatePath(dag, "$.gates.build.decision"), "gates.node_generated_1.decision");
  for (const statePath of ["nodes.node_generated_1.output", "nodes.unknown.output", "output.decision", "request.build"]) {
    assert.equal(runtimeNodeStatePath(dag, statePath), statePath);
  }
  const duplicate = { ...node, node_id: "node_generated_2" };
  assert.equal(runtimeNodeStatePath({ nodes: [node, duplicate] }, "nodes.build.output"), "nodes.build.output");
});
