import test from "node:test";
import assert from "node:assert/strict";
import { workflowProgressModel, renderWorkflowProgressPanel } from "../src/workflow-progress-view.js";

const detail = () => ({ dag: { dag_id: "dag", title: "Development", status: "running", nodes: [
  { node_id: "ux", name: "UX", status: "completed", depends_on: [] },
  { node_id: "front", name: "Frontend", kind: "agent_task", status: "running", depends_on: ["ux"], binding_snapshot: { model: "chosen-model" } },
  { node_id: "back", name: "Backend", status: "running", depends_on: [] },
  { node_id: "review", name: "Review", status: "queued", depends_on: ["front", "back"] },
], edges: [{ from_node_id: "ux", to_node_id: "front" }] }, gates: [] });

test("parallel progress uses actual node statuses, deduplicates dependencies and supports selection", () => {
  const data = detail();
  const before = JSON.stringify(data);
  const model = workflowProgressModel(data, "back");
  assert.equal(model.completed, 1);
  assert.equal(model.current.length, 2);
  assert.equal(model.edges.length, 3);
  assert.equal(model.selected.node_id, "back");
  const html = renderWorkflowProgressPanel(data);
  assert.equal((html.match(/data-action="select-workflow-progress-node"/g) || []).length, 4);
  assert.match(html, /Frontend: Running · Backend: Running/);
  assert.match(html, /chosen-model/);
  assert.match(html, /value="1"/);
  assert.equal((html.match(/class="workflow-progress-node tone-info is-executing/g) || []).length, 2);
  assert.match(html, /workflow-progress-edge-flow/);
  assert.match(html, /data-workflow-status="running"/);
  assert.equal(JSON.stringify(data), before);
});

test("a fresh human gate is visible without treating rejection as a failed task", () => {
  const data = detail();
  data.dag.nodes[1] = { ...data.dag.nodes[1], kind: "human_gate", status: "blocked" };
  data.gates = [{ gate_id: "old", node_id: "front", status: "rejected" },
    { gate_id: "new", node_id: "front", status: "pending", prompt: "Accept this revision?" }];
  const model = workflowProgressModel(data);
  assert.equal(model.steps[1].status, "waiting_human");
  assert.equal(model.steps[1].gate.gate_id, "new");
  assert.match(renderWorkflowProgressPanel(data), /Accept this revision?/);
});

test("rework shows the queued revision and retains independent completed branches", () => {
  const data = detail();
  data.dag.nodes[1].status = "queued";
  data.dag.nodes[1].metadata = { rework_history: [{ round: 1 }] };
  data.dag.nodes[2].status = "completed";
  const model = workflowProgressModel(data);
  assert.equal(model.completed, 2);
  assert.equal(model.selected.node_id, "front");
  assert.match(renderWorkflowProgressPanel(data), /Revision 1 · previous results saved/);
});

test("live and compact maps show configured human and selective developer returns without changing progress", () => {
  const data = detail();
  data.dag.nodes[3].rework = { when: { path: "output.decision", operator: "equals", value: "revise" },
    allowed_target_node_ids: ["front", "back"], target_node_ids_path: "output.targets", return_to_node_id: "review" };
  data.dag.nodes.push({ node_id: "human", name: "Human acceptance", kind: "human_gate", status: "queued", depends_on: ["review"],
    rework: { when: { path: "output.decision", operator: "equals", value: "rejected" }, allowed_target_node_ids: [], return_to_node_id: "review" } });
  const before = JSON.stringify(data);
  for (const compact of [false, true]) {
    const html = renderWorkflowProgressPanel(data, { compact });
    assert.equal((html.match(/data-workflow-rework-from=/g) || []).length, 4);
    assert.doesNotMatch(html, /data-workflow-rework-from="human" data-workflow-rework-to="review"/);
    assert.match(html, /data-workflow-rework-from="human" data-workflow-rework-to="front"/);
    assert.match(html, /data-workflow-rework-from="human" data-workflow-rework-to="back"/);
    assert.match(html, /data-workflow-rework-from="review" data-workflow-rework-to="front"/);
    assert.match(html, /data-workflow-rework-from="review" data-workflow-rework-to="back"/);
    assert.equal((html.match(/class="workflow-progress-edge-flow"/g) || []).length, 1);
    assert.equal(workflowProgressModel(data).edges.length, 4);
    assert.equal(workflowProgressModel(data).completed, 1);
  }
  assert.equal(JSON.stringify(data), before);
});

test("paused, failed, skipped and terminal states never look like ongoing work", () => {
  const data = detail();
  data.dag.status = "completed";
  data.dag.nodes.forEach(node => { node.status = "completed"; });
  data.dag.nodes[3].status = "skipped";
  assert.ok(renderWorkflowProgressPanel(data).includes("3 completed · 1 skipped / 4 steps"));
  assert.match(renderWorkflowProgressPanel(data), /All workflow steps are settled/);
  data.dag.status = "paused";
  assert.match(renderWorkflowProgressPanel(data), /Workflow paused/);
  data.dag.status = "failed";
  data.dag.nodes[1].status = "failed";
  assert.match(renderWorkflowProgressPanel(data), /Frontend: Failed/);
  data.dag.status = "cancelled";
  data.dag.nodes[1].status = "running";
  assert.match(renderWorkflowProgressPanel(data), /Execution stopped; recorded results are retained/);
  assert.doesNotMatch(renderWorkflowProgressPanel(data), /Frontend: Running/);
});

test("untrusted labels are escaped and missing runtime data invents no progress", () => {
  assert.equal(renderWorkflowProgressPanel(null), "");
  const data = detail();
  data.dag.nodes[0].name = "<script>";
  data.dag.nodes[1].objective = "<img src=x>";
  const html = renderWorkflowProgressPanel(data);
  assert.doesNotMatch(html, /<script>|<img /);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img src=x&gt;/);
});

test("recorded rework explains the source, selected targets and return without rerunning other branches", () => {
  const data = detail();
  data.dag.nodes[1].metadata = { rework_history: [{ source_node_id: "review", round: 1,
    target_node_ids: ["front"], return_to_node_id: "review", recorded_at: "2026-10-20T01:40:24Z",
    feedback: ["Fix the drag ordering test."] }] };
  data.dag.nodes[2].status = "completed";
  for (const compact of [false, true]) {
    const html = renderWorkflowProgressPanel(data, { compact, selectedNodeId: "back" });
    assert.match(html, /data-workflow-transition-source="review"/);
    assert.match(html, /Review → Frontend/);
    assert.match(html, /Fix the drag ordering test\./);
    assert.match(html, /返工完成后回到 Review/);
    assert.match(html, /未选中的节点保留原结果/);
    assert.match(html, /data-node-id="back" data-status="completed"/);
    assert.equal((html.match(/class="workflow-progress-node tone-info is-executing/g) || []).length, 1);
    assert.match(html, /Frontend: Running/);
    assert.doesNotMatch(html, /Backend: Running/);
  }
});

test("only an actual recorded transition is shown, not a configured return path", () => {
  const data = detail();
  data.dag.nodes[3].rework = { allowed_target_node_ids: ["front"], return_to_node_id: "review" };
  assert.doesNotMatch(renderWorkflowProgressPanel(data), /data-workflow-transition-source/);
});

test("the latest human rework is shown with escaped feedback, independently of history array order", () => {
  const data = detail();
  data.dag.nodes.push({ node_id: "human", name: "Human review", status: "queued", kind: "human_gate" });
  data.dag.nodes[1].metadata = { rework_history: [{ source_node_id: "human", round: 2,
    target_node_ids: ["front", "back"], return_to_node_id: "review", recorded_at: "2026-10-20T02:00:00Z",
    human_feedback: "<script>Fix contrast</script>" }, { source_node_id: "review", round: 1,
    target_node_ids: ["front"], recorded_at: "2026-10-20T01:00:00Z", feedback: ["Old feedback"] }] };
  const html = renderWorkflowProgressPanel(data);
  assert.match(html, /data-workflow-transition-source="human"/);
  assert.match(html, /Human review → Frontend、Backend/);
  assert.match(html, /&lt;script&gt;Fix contrast&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>|Old feedback/);
});

test("motion follows actual execution, never a human gate or stale running node in a stopped DAG", () => {
  const data = detail();
  const running = renderWorkflowProgressPanel(data);
  assert.equal((running.match(/class="workflow-progress-edge-flow"/g) || []).length, 1);
  assert.ok(running.includes("<b>2</b> running"));
  assert.ok(running.includes("<b>0</b> need attention"));
  assert.match(running, /data-workflow-edge-from="ux" data-workflow-edge-to="front"/);
  data.dag.nodes[1].status = "waiting_human";
  data.dag.nodes[2].status = "completed";
  data.dag.status = "waiting_human";
  const waiting = renderWorkflowProgressPanel(data);
  assert.match(waiting, /workflow-progress-edge is-waiting/);
  assert.ok(waiting.includes("<b>1</b> need attention"));
  assert.doesNotMatch(waiting, /is-executing|workflow-progress-edge-flow/);
  data.dag.nodes[1].status = "running";
  for (const status of ["paused", "failed", "cancelled", "completed"]) {
    data.dag.status = status;
    assert.doesNotMatch(renderWorkflowProgressPanel(data), /is-executing|workflow-progress-edge-flow/);
  }
});

test("compact conversation view has one header and slim progress without losing step details or decisions", () => {
  const data = detail();
  data.dag.nodes[1].task_id = "task";
  const html = renderWorkflowProgressPanel(data, { compact: true, header: '<header class="picker">Workflow picker</header>' });
  assert.ok(html.includes('class="picker"'));
  assert.ok(html.includes('class="conversation-workflow-progress"'));
  assert.ok(html.includes("1 / 4 completed"));
  assert.ok(!html.includes('class="workflow-progress-overview"'));
  assert.ok(!html.includes('class="workflow-progress-legend"'));
  assert.ok(html.includes('<details class="workflow-progress-inspector"'));
  assert.ok(html.includes("Open Agent conversation"));
  assert.ok(html.includes("chosen-model"));
  data.gates = [{ node_id: "front", status: "pending", prompt: "Review the revision" }];
  const gated = renderWorkflowProgressPanel(data, { compact: true, selectedNodeId: "front" });
  assert.ok(gated.includes('data-workflow-selected-node="front" open'));
  assert.ok(gated.includes("Review the revision"));
  data.dag.status = "completed";
  data.gates = [];
  data.dag.nodes.forEach(node => { node.status = "completed"; });
  data.dag.nodes[3].status = "skipped";
  const finished = renderWorkflowProgressPanel(data, { compact: true });
  assert.ok(finished.replace(/<[^>]*>/g, "").includes("3 / 4 completed · 1 skipped"));
  assert.ok(finished.includes('data-workflow-selected-node="back"'));
  assert.ok(!finished.includes("is-executing"));
  assert.ok(renderWorkflowProgressPanel(data, { compact: true, selectedNodeId: "ux", expandedNodeId: "ux" }).includes('data-workflow-selected-node="ux" open'));
});

test("queued aggregate explains what it waits on and flags failed upstream", () => {
  const data = { dag: { dag_id: "d", status: "running", nodes: [
    { node_id: "sh", name: "上海", status: "running", depends_on: [] },
    { node_id: "bj", name: "北京", status: "failed", depends_on: [] },
    { node_id: "agg", name: "汇总", status: "queued", depends_on: ["sh", "bj"] },
  ], edges: [] }, gates: [] };
  const now = Date.parse("2026-01-01T00:12:01Z");
  const delegations = [{ node_id: "sh", run_started_at: "2026-01-01T00:00:00Z" }, { node_id: "bj", run_error_code: "agent_task_timeout" }];
  const model = workflowProgressModel(data, "agg", { delegations, now });
  const waiting = model.steps.find(step => step.node_id === "agg").waiting;
  assert.equal(waiting.text, "等待 上海（运行中 12:01） · 北京（失败：超时）");
  assert.equal(waiting.stuck, true);
  const html = renderWorkflowProgressPanel(data, { selectedNodeId: "agg", delegations, now });
  assert.match(html, /「Retry」/);
  assert.match(html, /上游失败，需重试/);
});

test("a node blocked by the runtime budget is explained and its dependants wait on that decision", () => {
  const data = { dag: { dag_id: "d", status: "waiting_human", nodes: [
    { node_id: "bj", name: "北京", status: "blocked", depends_on: [], metadata: { blocked_reason: "runtime_budget" } },
    { node_id: "sum", name: "汇总", status: "queued", depends_on: ["bj"] },
  ], edges: [] }, gates: [] };
  const model = workflowProgressModel(data);
  assert.equal(model.steps[0].waiting.text, "北京：运行预算用完，等待决定");
  assert.equal(model.steps[1].waiting.text, "等待 北京（运行预算用完，等待决定）");
  assert.equal(model.steps[1].waiting.stuck, false);
  assert.match(model.steps[1].waiting.hint, /运行预算已用完/);
});
