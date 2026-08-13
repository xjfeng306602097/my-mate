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
  assert.deepEqual(taskTimelineFilters(items), { all: 7, conversation: 2, agents: 1, tools: 1, files: 2, decisions: 1 });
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
  assert.equal(items.length, 20);
  assert.equal(items.every((item) => item.kind === "agent"), true);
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
  assert.equal(items.some((item) => item.key === "agent-event:done"), true);
});
