import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../scripts/desktop-natural-language-dag-e2e.mjs", import.meta.url), "utf8");

test("DAG acceptance validates an explicit launch record before any UI connection", () => {
  assert.match(source, /MY_MATE_DESKTOP_LAUNCH_RECORD/u);
  assert.match(source, /assertDesktopLaunchRecord\(launchRecord, process\.env\)/u);
});

test("existing DAG retry is explicit, UI-owned, and baselined before mutation", () => {
  assert.match(source, /const retryExisting = process\.argv\.includes\("--retry-existing"\)/);
  assert.match(source, /--retry-existing requires an existing session and proposal/);
  assert.match(source, /retryExisting: '\[data-action="retry-task-agent-dag"\]'/);
  assert.match(source, /05-pre-retry-state\.json/);
  assert.match(source, /checkpoints\/latest/);
  assert.match(source, /await click\(client, selectors\.retryExisting\)/);
  assert.match(source, /retryBaseline\.event_ids\.has\(event\.event_id\)/);
  assert.doesNotMatch(source, /api\/agent-dags\/\$\{encodeURIComponent\(ids\.dagId\)\}\/retry/);
});

test("resume observes Task activity and blocks retry behind a pending dispatch receipt gate", () => {
  assert.match(source, /proposal\.compiled_agent_dag_id !== sessionDetail\?\.agent_dag\?\.dag_id/);
  assert.match(source, /taskActivity: '\[data-action="open-task-rail-tab"\]\[data-tab="task"\]'/);
  assert.match(source, /taskActivityRail: 'aside\[aria-label="Task activity"\]'/);
  assert.match(source, /visible Task activity rail/);
  assert.match(source, /pendingReceiptGates/);
  assert.match(source, /gate\.category === "dispatch_receipt"/);
  assert.match(source, /Cannot retry while a dispatch receipt gate is pending; complete its explicit abandon decision first/);
});

test("terminal resume uses the rendered DAG Run control and preserves completed generations", () => {
  assert.match(source, /const resumeExisting = process\.argv\.includes\("--resume-existing"\)/);
  assert.match(source, /--resume-existing requires an existing session and proposal/);
  assert.match(source, /Choose either --retry-existing or --resume-existing/);
  assert.match(source, /runExisting: '\[data-action="run-agent-dag"\]'/);
  assert.match(source, /agentRunsTab: '\[data-action="switch-agent-tab"\]\[data-tab="runs"\]'/);
  assert.match(source, /await click\(client, selectors\.agentRunsTab\)/);
  assert.match(source, /05-pre-resume-state\.json/);
  assert.match(source, /recovered_ready_dag_resumed_through_rendered_run_control/);
  assert.match(source, /end_node_id: endNode\.node_id/);
  assert.match(source, /end_definition_id: definitionId\(endNode\)/);
  assert.match(source, /agent_run_ids: new Set/);
  assert.match(source, /agent_run_budget:/);
  assert.doesNotMatch(source, /api\/agent-dags\/\$\{encodeURIComponent\(ids\.dagId\)\}\/run/);
});

test("terminal resume matches the End event UUID while retaining definition-based node checks", async () => {
  process.env.MY_MATE_FINAL_DAG_DRIVER_TEST = "1";
  const { onlyEndAdvancedAfterResume } = await import(`../scripts/desktop-natural-language-dag-e2e.mjs?contract=${Date.now()}`);
  const baseline = {
    event_ids: new Set(["old-event"]),
    end_node_id: "node-end-uuid",
    end_definition_id: "end",
    node_statuses: { worker: "completed", end: "queued" },
    generation_by_node: { worker: 3, end: 0 },
    agent_run_ids: new Set(["agent-run-worker"]),
    agent_run_budget: 10,
  };
  const dagDetail = {
    dag: {
      budget_usage: { agent_runs: 10 },
      nodes: [
        { node_id: "node-worker-uuid", status: "completed", metadata: { definition_node_id: "worker", execution_generation: 3 } },
        { node_id: "node-end-uuid", status: "completed", metadata: { definition_node_id: "end", execution_generation: 0 } },
      ],
    },
    agent_runs: [{ agent_run_id: "agent-run-worker" }],
  };
  assert.equal(onlyEndAdvancedAfterResume({
    dagDetail,
    events: { items: [{ event_id: "old-event", node_id: "node-worker-uuid", type: "node.completed" }, { event_id: "new-end", node_id: "node-end-uuid", type: "node.completed" }, { event_id: "run-completed", node_id: "dag-uuid", type: "run.completed" }] },
    baseline,
    dagId: "dag-uuid",
  }), true);
  assert.equal(onlyEndAdvancedAfterResume({
    dagDetail,
    events: { items: [{ event_id: "wrong-end", node_id: "end", type: "node.completed" }] },
    baseline,
    dagId: "dag-uuid",
  }), false);
  delete process.env.MY_MATE_FINAL_DAG_DRIVER_TEST;
});
