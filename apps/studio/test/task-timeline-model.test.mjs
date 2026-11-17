import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTaskTimeline,
  filterTaskTimeline,
  taskTimelineFilters,
} from "../src/task-timeline-model.js";

test("projects conversation, tools, Agents, decisions, files and artifacts into one timeline", () => {
  const items = buildTaskTimeline({
    messages: [
      { message_id: "m1", role: "user", created_at: "2026-01-01T00:00:00Z", content: { text: "Build it" } },
      { message_id: "m2", role: "orchestrator", created_at: "2026-01-01T00:00:01Z", content: { text: "Starting" } },
    ],
    conversation_actions: [{ action_id: "a1", tool_name: "shell", status: "succeeded", completed_at: "2026-01-01T00:00:02Z", arguments: { command: "npm test" } }],
    agent_delegations: [{ node_id: "frontend", role_label: "Frontend", status: "running", events: [{ event_id: "e1", type: "agent.started", status: "running", created_at: "2026-01-01T00:00:03Z", summary: "Implementing UI" }] }],
    workspace_change_set: { change_set_id: "c1", status: "pending", created_at: "2026-01-01T00:00:04Z", changes: [{ relative_path: "src/app.ts" }] },
    artifacts: [{ artifact_id: "f1", name: "report.pdf", created_at: "2026-01-01T00:00:05Z" }],
    pending_approvals: [{ approval_id: "p1", summary: "Allow publish", created_at: "2026-01-01T00:00:06Z" }],
  });
  assert.deepEqual(taskTimelineFilters(items), { all: 7, conversation: 2, workflows: 0, agents: 1, tools: 1, files: 2, decisions: 1 });
  assert.equal(items[0].title, "Approval required");
  assert.equal(filterTaskTimeline(items, "agents")[0].nodeId, "frontend");
  assert.equal(filterTaskTimeline(items, "tools")[0].summary, "npm test");
});
test("deduplicates the current workspace Change Set from history", () => {
  const changeSet = { change_set_id: "c1", status: "applied", changes: [] };
  const items = buildTaskTimeline({ workspace_change_sets: [changeSet], workspace_change_set: changeSet });
  assert.equal(items.filter((item) => item.kind === "change_set").length, 1);
});

test("filters deltas and caps large histories", () => {
  const events = Array.from({ length: 120 }, (_, index) => ({
    event_id: `event-${index}`,
    type: index % 2 ? "agent.progress" : "agent.message.delta",
    status: "running",
    sequence: index,
  }));
  const items = buildTaskTimeline({ agent_delegations: [{ node_id: "worker", events }] }, { limit: 20 });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "agent");
  assert.equal(items[0].eventCount, 60);
  assert.match(items[0].summary, /60 lifecycle events/);
});

test("summary mode keeps milestones and blockers while hiding successful raw tool process", () => {
  const items = buildTaskTimeline({
    conversation_actions: [
      { action_id: "read-ok", tool_name: "workspace_read_text", status: "succeeded" },
      { action_id: "test-failed", tool_name: "workspace_run_command", status: "failed", error_code: "command_failed" },
    ],
    agent_delegations: [{
      node_id: "worker",
      events: [
        { event_id: "progress", type: "agent.progress", status: "running", summary: "raw delta" },
        { event_id: "done", type: "agent.completed", status: "succeeded", summary: "Worker returned" },
      ],
    }],
  }, { summaryOnly: true });
  assert.equal(items.some((item) => item.key === "action:read-ok"), false);
  assert.equal(items.some((item) => item.key === "action:test-failed"), true);
  assert.equal(items.some((item) => item.key === "agent-event:progress"), false);
  assert.equal(items.some((item) => item.key === "agent-lifecycle:dag:worker"), true);
  assert.equal(items.find((item) => item.kind === "agent")?.eventCount, 1);
});

test("collapses retry and completion events into one logical Agent lifecycle", () => {
  const items = buildTaskTimeline({
    agent_delegations: [{
      dag_id: "dag-retry",
      node_id: "frontend",
      role_label: "Frontend",
      status: "completed",
      events: [
        { event_id: "attempt-1", type: "agent.failed", status: "failed", sequence: 1, summary: "Attempt 1 failed" },
        { event_id: "attempt-2", type: "agent.started", status: "running", sequence: 2, summary: "Attempt 2 started" },
        { event_id: "attempt-2-done", type: "agent.completed", status: "completed", sequence: 3, summary: "Completed" },
      ],
    }],
  });
  const agents = filterTaskTimeline(items, "agents");
  assert.equal(agents.length, 1);
  assert.equal(agents[0].key, "agent-lifecycle:dag-retry:frontend");
  assert.equal(agents[0].eventCount, 3);
  assert.equal(agents[0].status, "completed");
});

test("preserves every root DAG as one Workflow item and prioritizes the active run", () => {
  const items = buildTaskTimeline({
    messages: [{ message_id: "newer-message", role: "user", created_at: "2026-01-03T00:00:00Z", content: { text: "Run it again" } }],
    agent_dags: [
      {
        dag_id: "dag-completed",
        parent_dag_id: null,
        title: "Ship product",
        objective: "Deliver the same product",
        status: "completed",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T01:00:00Z",
        nodes: [{ node_id: "build", status: "completed" }, { node_id: "review", status: "completed" }],
      },
      {
        dag_id: "dag-running",
        parent_dag_id: null,
        title: "Ship product",
        objective: "Deliver the same product",
        status: "running",
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-02T01:00:00Z",
        nodes: [{ node_id: "build", status: "completed" }, { node_id: "review", status: "running" }],
      },
      {
        dag_id: "dag-child",
        parent_dag_id: "dag-running",
        title: "Nested verification",
        status: "running",
        nodes: [{ node_id: "verify", status: "running" }],
      },
    ],
    agent_delegations: [
      { dag_id: "dag-running", node_id: "review", status: "running" },
      { dag_id: "dag-child", node_id: "verify", status: "running" },
    ],
  });
  const workflows = filterTaskTimeline(items, "workflows");
  assert.equal(workflows.length, 2, "child DAGs and Agent nodes belong inside their root Workflow");
  assert.deepEqual(workflows.map((item) => item.dagId), ["dag-running", "dag-completed"]);
  assert.equal(items[0].dagId, "dag-running", "an active Workflow stays above newer non-Workflow activity");
  assert.equal(workflows[0].workflowDagCount, 2);
  assert.equal(workflows[0].workflowNodeCount, 3);
  assert.match(workflows[0].summary, /1\/3 steps completed.*2 running/);
  assert.match(workflows[1].summary, /Final result ready/);
  assert.equal(filterTaskTimeline(items, "agents").length, 0);
  assert.equal(taskTimelineFilters(items).workflows, 2);
});
