import assert from "node:assert/strict";
import test from "node:test";
import {
  agentRunGridCellSummary,
  agentRunGridResultPreview,
  agentRunGridStatusTone,
  normalizeAgentRunGrid,
} from "../src/agent-run-grid-model.js";

test("run grid normalizes missing historical cells to N/A", () => {
  const grid = normalizeAgentRunGrid({
    selected_dag_id: "dag_2",
    runs: [{ dag_id: "dag_1" }, { dag_id: "dag_2" }],
    rows: [{ definition_node_id: "deploy", cells: [{ dag_id: "dag_1", applicable: false, status: "not_applicable" }] }],
  });
  assert.equal(grid.rows[0].cells.length, 2);
  assert.equal(grid.rows[0].cells[1].status, "not_applicable");
  assert.equal(agentRunGridStatusTone("not_applicable"), "muted");
});

test("run grid summarizes fanout attempts, outputs, and verification", () => {
  assert.equal(agentRunGridCellSummary({
    applicable: true,
    instance_count: 3,
    attempt_count: 4,
    artifact_count: 2,
    verification_status: "verified",
  }), "3 parallel items / 4 attempts / 2 outputs / verified");
  assert.equal(agentRunGridStatusTone("failed"), "danger");
});

test("run grid presents structured and long results without exposing raw data by default", () => {
  const structured = agentRunGridResultPreview({
    summary: JSON.stringify({
      protocol_version: "agent-result.v2",
      facts: { incident_id: "INC-001", nested: { summary: "Deployment checks passed for the production candidate." } },
      internal_id: "result_123",
    }),
  });
  assert.equal(structured.preview, "Deployment checks passed for the production candidate.");
  assert.equal(structured.structured, true);
  assert.equal(structured.truncated, true);
  assert.match(structured.full, /agent-result\.v2/u);

  const long = agentRunGridResultPreview({ summary: "A".repeat(500) }, 100);
  assert.equal(long.preview.length, 100);
  assert.equal(long.preview.endsWith("..."), true);
  assert.equal(long.truncated, true);
});
