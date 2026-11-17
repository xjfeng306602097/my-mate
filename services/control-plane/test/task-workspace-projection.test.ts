import assert from "node:assert/strict";
import test from "node:test";
import { projectAgentTaskChangedFiles, projectBrowserDebugSummary, projectTaskGuide } from "../src/task-workspace-projection.js";
import type {
  AgentDagRecord,
  AgentDelegationProjection,
  BrowserPreviewSessionProjection,
  ConversationActionRecord,
  SessionRecord,
} from "../src/types.js";

test("task guide projects canonical AgentDag nodes with delegation summaries", () => {
  const dag = {
    dag_id: "dag-guide",
    nodes: [
      { node_id: "frontend", name: "Build frontend", status: "running", metadata: {} },
      { node_id: "review", name: "Review result", status: "blocked", metadata: { blocked_reason: "Needs approval" } },
    ],
  } as unknown as AgentDagRecord;
  const delegations = [{
    node_id: "frontend",
    status: "running",
    agent_name: "Frontend Agent",
    objective: "Implement the task workspace",
    latest_summary: "Conversation shell is being updated.",
    child_session_id: "child-1",
    artifacts: [{ artifact_id: "artifact-1" }],
  }] as unknown as AgentDelegationProjection[];
  const session = { session_id: "session-1", title: "Task", status: "running" } as SessionRecord;

  const guide = projectTaskGuide({ dag, delegations, session });
  assert.deepEqual(guide[0], {
    dag_id: "dag-guide",
    step_id: "frontend",
    title: "Build frontend",
    status: "working",
    summary: "Conversation shell is being updated.",
    agent_name: "Frontend Agent",
    output_count: 1,
    changed_file_count: 0,
    acceptance_status: "pending",
    child_session_id: "child-1",
  });
  assert.equal(guide[1]?.status, "waiting_human");
  assert.equal(guide[1]?.blocked_reason, "Needs approval");
});

test("task guide does not report an accepted assignment as completed work", () => {
  const dag = {
    dag_id: "dag-accepted",
    nodes: [{ node_id: "research", name: "Competitor research", status: "queued", metadata: {} }],
  } as unknown as AgentDagRecord;
  const delegations = [{
    node_id: "research",
    status: "accepted",
    agent_name: "Research Agent",
    objective: "Compare competing products",
    artifacts: [],
  }] as unknown as AgentDelegationProjection[];
  const session = { session_id: "session-accepted", title: "Task", status: "running" } as SessionRecord;

  const guide = projectTaskGuide({ dag, delegations, session });
  assert.equal(guide[0]?.status, "queued");
  assert.equal(guide[0]?.summary, "Compare competing products");
});

test("task guide preserves every parallel compatibility DAG and its owning identity", () => {
  const dags = [
    { dag_id: "dag-domestic", nodes: [{ node_id: "research", name: "Domestic research", status: "running", metadata: {} }] },
    { dag_id: "dag-global", nodes: [{ node_id: "research", name: "Global research", status: "queued", metadata: {} }] },
  ] as unknown as AgentDagRecord[];
  const delegations = [
    { dag_id: "dag-domestic", node_id: "research", status: "running", agent_name: "Domestic Agent", artifacts: [] },
    { dag_id: "dag-global", node_id: "research", status: "accepted", agent_name: "Global Agent", artifacts: [] },
  ] as unknown as AgentDelegationProjection[];
  const session = { session_id: "session-parallel", title: "Parallel task", status: "running" } as SessionRecord;

  const guide = projectTaskGuide({ dag: dags[0], dags, delegations, session });
  assert.deepEqual(guide.map((step) => [step.dag_id, step.step_id, step.status]), [
    ["dag-domestic", "research", "working"],
    ["dag-global", "research", "queued"],
  ]);
});

test("browser debug summary groups bounded browser actions under the active Preview", () => {
  const previews = [{
    preview_session_id: "preview-1",
    session_id: "session-1",
    allowed_origin: "http://127.0.0.1:4321",
    status: "ready",
    console_error_count: 2,
    console_warning_count: 3,
    network_failure_count: 4,
    viewport: "desktop",
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:01:00.000Z",
    closed_at: null,
  }] as BrowserPreviewSessionProjection[];
  const actions = [
    {
      tool_name: "browser_console",
      result: { items: [{ level: "error" }, { level: "warning" }] },
      updated_at: "2026-08-01T00:02:00.000Z",
    },
    {
      tool_name: "browser_network_failures",
      result: { items: [{ code: "ERR_FAILED" }] },
      updated_at: "2026-08-01T00:03:00.000Z",
    },
    {
      tool_name: "browser_set_viewport",
      result: { viewport: "mobile" },
      updated_at: "2026-08-01T00:04:00.000Z",
    },
  ] as unknown as ConversationActionRecord[];

  assert.deepEqual(projectBrowserDebugSummary(previews, actions), {
    preview_session_id: "preview-1",
    action_count: 3,
    console_error_count: 2,
    console_warning_count: 3,
    network_failure_count: 4,
    viewport: "mobile",
    latest_action_at: "2026-08-01T00:04:00.000Z",
  });
});

test("Agent step files are attributed from durable task path claims", () => {
  assert.deepEqual(projectAgentTaskChangedFiles({
    taskId: "task-backend",
    pathClaims: {
      "src/api.ts": { agent_task_id: "task-backend" },
      "src/app.ts": { agent_task_id: "task-frontend" },
      "test/api.test.ts": { agent_task_id: "task-backend" },
    },
    files: [{
      relative_path: "src/api.ts",
      kind: "modified",
      added_lines: 12,
      deleted_lines: 3,
      change_set_id: "changes-1",
    }],
    changeSetId: "changes-1",
  }), [
    { relative_path: "src/api.ts", kind: "modified", added_lines: 12, deleted_lines: 3, change_set_id: "changes-1" },
    { relative_path: "test/api.test.ts", kind: "modified", added_lines: 0, deleted_lines: 0, change_set_id: "changes-1" },
  ]);
});
