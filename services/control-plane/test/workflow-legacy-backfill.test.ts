import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backfillWorkflowLegacy, type WorkflowLegacyRecord } from "../src/data-migrations/domain-backfills/workflow-legacy-backfill.js";

test("workflow legacy proposal/run-plan/route records backfill losslessly", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const source: WorkflowLegacyRecord[] = [
      { collection: "dag_proposals", path: "dag-proposals/session-1/proposal-1.json", value: { proposal_id: "proposal-1", session_id: "session-1", status: "review_ready", title: "Research", assignments: [{ node_id: "a" }] } },
      { collection: "run_plans", path: "run-plans/run-1.json", value: { run_id: "run-1", workspace_id: "workspace-1", status: "queued", compiled_nodes: [{ node_run_id: "node-1" }] } },
      { collection: "run_plan_initial", path: "run-plan-initial/run-1.json", value: { run_id: "run-1", workspace_id: "workspace-1", status: "queued" } },
      { collection: "run_routes", path: "run-routes/run-1.json", value: { run_id: "run-1", route_kind: "compiled", edges: [{ from: "a", to: "b" }] } },
    ];
    const report = backfillWorkflowLegacy({ database, source });
    assert.equal(report.sourceRecords, 4);
    assert.equal(report.quarantined.length, 0);
    assert.equal(report.migrated.dag_proposals, 1);
    assert.equal(database.prepare("SELECT json_extract(record_json, '$.assignments[0].node_id') AS node FROM relational_dag_proposals WHERE proposal_id='proposal-1'").get()?.node, "a");
    assert.equal(database.prepare("SELECT json_extract(record_json, '$.compiled_nodes[0].node_run_id') AS node FROM relational_run_plans WHERE run_id='run-1'").get()?.node, "node-1");
    const replay = backfillWorkflowLegacy({ database, source });
    assert.equal(replay.alreadyPresent.dag_proposals, 1);
  } finally { database.close(); }
});
