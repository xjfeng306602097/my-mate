import assert from "node:assert/strict";
import test from "node:test";
import { renderWorkflowTiming } from "../src/workflow-timing-view.js";
import { renderWorkflowProgressPanel } from "../src/workflow-progress-view.js";

const timing = { measurement: "agent_run_and_gate_spans_not_provider_latency", coverage: "complete", elapsed_ms: 110_000,
  execution_span_ms: 60_000, gate_wait_ms: 50_000, execution_gate_overlap_ms: 0, unattributed_ms: 0,
  phases: { node_ms: 30_000, coordination_ms: 0, aggregation_ms: 30_000 } };

test("workflow timing is opt-in detail, preserves parallel scope and labels final delivery", () => {
  assert.equal(renderWorkflowTiming({}), "");
  const html = renderWorkflowTiming({ timing });
  assert.match(html, /Workflow timing/);
  assert.match(html, /1 min 50 s/);
  assert.match(html, /Parallel spans are counted once/);
  assert.match(html, /not additive or a critical path/);
  assert.match(html, /Final delivery spans/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.match(renderWorkflowProgressPanel({ timing, dag: { dag_id: "dag", status: "completed", nodes: [], edges: [] } }), /data-workflow-timing/);
});

test("unmeasured data is not displayed as zero or injected into markup", () => {
  const html = renderWorkflowTiming({ timing: { ...timing, coverage: "<img src=x>", execution_span_ms: null, elapsed_ms: "<script>" } });
  assert.match(html, /Not measured/);
  assert.match(html, /unavailable coverage/);
  assert.match(html, /timestamps are missing/);
  assert.doesNotMatch(html, /<img|<script>/);
});
