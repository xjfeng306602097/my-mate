import test from "node:test";
import assert from "node:assert/strict";
import { buildDagLayout, findDagLayoutOverlaps } from "../src/dag-layout.js";
import { buildWorkflowReworkLayout, renderWorkflowReworkEdges, renderWorkflowReworkLegend, workflowReworkPolicy } from "../src/workflow-rework-view.js";

const nodes = [
  { node_id: "frontend", name: "前端" },
  { node_id: "backend", name: "后端" },
  { node_id: "review", name: "Review", depends_on: ["frontend", "backend"], rework: {
    when: { path: "output.decision", operator: "equals", value: "revise" },
    allowed_target_node_ids: ["frontend", "backend"], target_node_ids_path: "output.targets", return_to_node_id: "review" } },
  { node_id: "human", name: "人工验收", kind: "human_gate", depends_on: ["review"], rework: {
    when: { path: "output.decision", operator: "equals", value: "rejected" },
    allowed_target_node_ids: [], return_to_node_id: "review" } },
];
const layoutFor = source => buildDagLayout(source.map((node, order) => ({ id: node.node_id, order, width: 208, height: 112 })),
  source.flatMap(node => (node.depends_on || []).map(from => ({ from, to: node.node_id }))));

test("Human Loop inherits the existing developer scope and draws direct rework without cyclic dependencies", () => {
  const layout = layoutFor(nodes);
  const before = JSON.stringify({ nodes, layout });
  const rework = buildWorkflowReworkLayout(nodes, layout);
  assert.deepEqual(rework.edges.map(edge => [edge.from, edge.to]), [["review", "frontend"], ["review", "backend"], ["human", "frontend"], ["human", "backend"]]);
  assert.deepEqual(layout.invalidNodeIds, []);
  assert.deepEqual(findDagLayoutOverlaps(layout), []);
  assert.equal(layout.edges.length, 3);
  assert.equal(JSON.stringify({ nodes, layout }), before);
  for (const edge of rework.edges) {
    assert.ok(edge.laneY > layout.bounds.contentHeight);
    assert.ok(edge.laneY < rework.height);
    assert.ok(edge.maxX <= rework.width);
    assert.match(edge.path, /^M [\d.]+ [\d.]+ H [\d.]+ V [\d.]+ H [\d.]+ V [\d.]+ H [\d.]+$/);
  }
  assert.equal(new Set(rework.edges.map(edge => edge.laneY)).size, 4);
  assert.ok(rework.height > layout.height);
  assert.match(renderWorkflowReworkLegend(rework), /未选中结果保留/);
  assert.match(renderWorkflowReworkLegend(rework), /直接分派选中的开发节点/);
  assert.ok(rework.edges.filter(edge => edge.human).every(edge => edge.direct && edge.title.includes("返工完成回到 Review")));
  assert.notEqual(rework.edges.find(edge => edge.from === "human" && edge.to === "frontend").arrow,
    rework.edges.find(edge => edge.from === "review" && edge.to === "frontend").arrow);
});

test("direct human selective rework is drawn only when the contract actually declares it", () => {
  const direct = structuredClone(nodes);
  direct[3].rework = { ...direct[3].rework, allowed_target_node_ids: ["frontend"], target_node_ids_path: "output.targets" };
  const rework = buildWorkflowReworkLayout(direct, layoutFor(direct));
  assert.deepEqual(rework.edges.filter(edge => edge.human).map(edge => edge.to), ["frontend"]);
});

test("human scope never expands to unrelated nodes, overrides explicit targets, or treats the return node as the work target", () => {
  const source = structuredClone(nodes);
  source.push({ node_id: "unrelated", name: "Other" });
  source[2].rework.max_rounds = 3;
  source[3].rework.max_rounds = 5;
  const policy = workflowReworkPolicy(source, source[3]);
  assert.deepEqual(policy.allowed_target_node_ids, ["frontend", "backend"]);
  assert.equal(policy.return_to_node_id, "review");
  assert.equal(policy.max_rounds, 3);
  assert.equal(source[3].rework.allowed_target_node_ids.length, 0);
  source[3].kind = "agent_task";
  assert.equal(workflowReworkPolicy(source, source[3]), source[3].rework);
  assert.deepEqual(buildWorkflowReworkLayout(source, layoutFor(source)).edges.filter(edge => edge.from === "human").map(edge => edge.to), ["review"]);
  source[3].kind = "human_gate";
  source[3].human_gate = { category: "tool_authorization" };
  assert.equal(workflowReworkPolicy(source, source[3]), source[3].rework);
  delete source[3].human_gate;
  source[2].rework.allowed_target_node_ids = [];
  assert.deepEqual(buildWorkflowReworkLayout(source, layoutFor(source)).edges.filter(edge => edge.human).map(edge => edge.to), ["review"]);
});

test("absent, invalid, duplicate and legacy policies do not invent routes or change a normal map", () => {
  const plain = [{ node_id: "only" }];
  const layout = layoutFor(plain);
  assert.deepEqual(buildWorkflowReworkLayout(plain, layout), { edges: [], width: layout.width, height: layout.height });
  assert.equal(renderWorkflowReworkEdges({ edges: [] }), "");
  assert.equal(renderWorkflowReworkLegend({ edges: [] }), "");
  const legacy = [{ id: "only", type: "human_gate", config: { rework: { return_to_node_id: "missing" } } }];
  assert.deepEqual(buildWorkflowReworkLayout(legacy, layout).edges, []);
  legacy[0].config.rework = { allowed_target_node_ids: ["only", "only", "missing"], target_node_ids_path: "output.targets", return_to_node_id: "only" };
  assert.equal(buildWorkflowReworkLayout(legacy, layout).edges.length, 1);
});

test("all model-controlled IDs, names and conditions are escaped in SVG and accessible route descriptions", () => {
  const unsafe = [{ node_id: '<img "bad">', name: "<script>", kind: "human_gate", rework: {
    when: { path: "<svg>", operator: "equals", value: '<img src=x onerror="bad">' }, return_to_node_id: '<img "bad">' } }];
  const rework = buildWorkflowReworkLayout(unsafe, layoutFor(unsafe));
  const html = renderWorkflowReworkEdges(rework) + renderWorkflowReworkLegend(rework);
  assert.doesNotMatch(html, /<img|<script|<svg>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&quot;bad&quot;/);
});
