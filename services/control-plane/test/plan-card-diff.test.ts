import assert from "node:assert/strict";
import test from "node:test";
import { buildPlanRevisionDiff } from "../src/plan-card-diff.js";
import type { SessionMessageRecord } from "../src/types.js";

function card(content: Record<string, unknown>): SessionMessageRecord {
  return { message_id: "plan", session_id: "session", role: "system", kind: "plan_card", content,
    created_at: "2026-10-19T00:00:00.000Z", linked_run_id: null, linked_node_run_id: null };
}

test("plan diff preserves node, frontier and warning changes", () => {
  const previous = card({ revision: 2, template_id: "old", candidate_plan: {
    compiled_nodes: [{ node_id: "frontend", name: "Frontend" }, { node_id: "backend", name: "Backend" }], frontier: ["frontend", "backend"],
  }, validation: { warnings: ["warning"] } });
  const diff = buildPlanRevisionDiff(previous, { template_id: "new", candidate_plan: {
    compiled_nodes: [{ node_id: "backend", name: "Backend" }, { node_id: "review", name: "Review" }], frontier: ["backend"],
  }, validation: { warnings: [] } });
  assert.ok(diff);
  assert.equal(diff.previous_revision, 2);
  assert.equal(diff.template_changed, true);
  assert.deepEqual(diff.added_nodes, ["Review (review)"]);
  assert.deepEqual(diff.removed_nodes, ["Frontend (frontend)"]);
  assert.equal(diff.node_count_delta, 0);
  assert.equal(diff.frontier_count_delta, -1);
  assert.equal(diff.warning_count_delta, -1);
});

test("plan diff handles missing and non-plan cards without inventing a revision", () => {
  const next = { template_id: "template", candidate_plan: {}, validation: {} };
  assert.equal(buildPlanRevisionDiff(null, next), null);
  assert.equal(buildPlanRevisionDiff({ ...card({}), kind: "text" }, next), null);
  const unchanged = buildPlanRevisionDiff(card({ template_id: "template" }), next);
  assert.deepEqual(unchanged?.summary_lines, ["No material planning changes detected."]);
});
