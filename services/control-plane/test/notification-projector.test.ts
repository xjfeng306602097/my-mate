import assert from "node:assert/strict";
import test from "node:test";
import { materializeAttentionNotifications } from "../src/notification-projector.js";
import {
  getNotificationProjectionCursor,
  listNotifications,
} from "../src/notification-store.js";
import type {
  AgentDagGateRecord,
  AgentDagRecord,
  SessionRecord,
} from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const noApprovals = () => [];
const noInputs = () => [];
const noRunRoute = () => null;

function session(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    session_id: "session-default",
    workspace_id: "default",
    title: "Notification Task",
    status: "completed",
    created_by: "test",
    created_at: "2026-08-05T00:00:00.000Z",
    updated_at: "2026-08-05T00:00:00.000Z",
    current_goal: null,
    current_plan_summary: null,
    latest_run_id: null,
    active_run_ids: [],
    last_orchestrator_message_id: null,
    confirmed_plan_revision: null,
    confirmed_plan_option: null,
    confirmed_proposal_id: null,
    archived: false,
    archived_at: null,
    archived_by: null,
    hidden: false,
    hidden_at: null,
    hidden_by: null,
    metadata: {},
    ...overrides,
  };
}

function projectorDependencies(input: {
  dags?: AgentDagRecord[];
  gates?: AgentDagGateRecord[];
  sessions?: SessionRecord[];
  now?: string;
}) {
  return {
    listApprovals: noApprovals,
    listHumanInputs: noInputs,
    getRunRoute: noRunRoute,
    listAgentDags: () => input.dags || [],
    listAgentDagGates: (_workspaceId: string, dagId?: string) =>
      (input.gates || []).filter((gate) => !dagId || gate.dag_id === dagId),
    listSessions: () => input.sessions || [],
    now: () => input.now || "2026-08-05T12:00:00.000Z",
  };
}

test("Human Gate and workspace authorization notifications use stable ids and dismiss after resolution", () => {
  resetTestRoot();
  const dag = {
    dag_id: "dag-notifications",
    workspace_id: "default",
    session_id: "session-gated",
  } as AgentDagRecord;
  const gates = [
    {
      gate_id: "gate-human",
      workspace_id: "default",
      dag_id: dag.dag_id,
      node_id: "node-human",
      task_id: "task-human",
      gate_type: "approval",
      status: "pending",
      category: null,
      prompt: "Approve the release?",
      input_schema: {},
      response: null,
      auto_resume: true,
      created_at: "2026-08-05T12:00:00.000Z",
      resolved_at: null,
      resolved_by: null,
    },
    {
      gate_id: "gate-workspace",
      workspace_id: "default",
      dag_id: dag.dag_id,
      node_id: "node-workspace",
      task_id: "task-workspace",
      gate_type: "approval",
      status: "pending",
      category: "workspace_authorization",
      prompt: "Allow writes to the selected Workspace?",
      input_schema: {},
      response: null,
      auto_resume: true,
      created_at: "2026-08-05T12:00:00.000Z",
      resolved_at: null,
      resolved_by: null,
    },
  ] satisfies AgentDagGateRecord[];
  const active = projectorDependencies({
    dags: [dag],
    gates,
    sessions: [session({ session_id: dag.session_id, status: "running" })],
  });
  materializeAttentionNotifications("default", active);
  materializeAttentionNotifications("default", active);

  const unread = listNotifications("default", "unread");
  assert.equal(unread.length, 2);
  assert.deepEqual(new Set(unread.map((item) => item.notification_id)), new Set([
    "notification:agent-dag-gate:gate-human",
    "notification:agent-dag-gate:gate-workspace",
  ]));
  assert.equal(unread.find((item) => item.resource_id === "gate-human")?.kind, "human_gate_required");
  assert.equal(unread.find((item) => item.resource_id === "gate-workspace")?.kind, "workspace_authorization_required");
  assert.equal(unread.every((item) => item.session_id === "session-gated"), true);

  materializeAttentionNotifications("default", projectorDependencies({
    dags: [dag],
    gates: [],
    sessions: [session({ session_id: dag.session_id, status: "running" })],
  }));
  assert.equal(listNotifications("default", "unread").length, 0);
  assert.equal(listNotifications("default", "all").every((item) => Boolean(item.dismissed_at)), true);
});

test("orphaned or archived AgentDag Gates are dismissed instead of linking to a missing Task", () => {
  resetTestRoot();
  const dag = {
    dag_id: "dag-orphaned",
    workspace_id: "default",
    session_id: "session-orphaned",
  } as AgentDagRecord;
  const gate = {
    gate_id: "gate-orphaned",
    workspace_id: "default",
    dag_id: dag.dag_id,
    node_id: "node-human",
    task_id: "task-human",
    gate_type: "approval",
    status: "pending",
    category: null,
    prompt: "Approve the orphaned Task?",
    input_schema: {},
    response: null,
    auto_resume: true,
    created_at: "2026-08-05T12:00:00.000Z",
    resolved_at: null,
    resolved_by: null,
  } satisfies AgentDagGateRecord;
  const visible = projectorDependencies({
    dags: [dag],
    gates: [gate],
    sessions: [session({ session_id: dag.session_id, status: "running" })],
  });
  materializeAttentionNotifications("default", visible);
  assert.equal(listNotifications("default", "unread").length, 1);

  materializeAttentionNotifications("default", projectorDependencies({ dags: [dag], gates: [gate] }));
  assert.equal(listNotifications("default", "unread").length, 0);
  assert.ok(listNotifications("default", "all")[0]?.dismissed_at);

  materializeAttentionNotifications("default", projectorDependencies({
    dags: [dag],
    gates: [gate],
    sessions: [session({ session_id: dag.session_id, status: "running", archived: true })],
  }));
  assert.equal(listNotifications("default", "unread").length, 0);
});

test("Task completion projection establishes a clean baseline then emits each new completion once", () => {
  resetTestRoot();
  const historical = session({
    session_id: "session-historical",
    updated_at: "2026-08-04T12:00:00.000Z",
  });
  materializeAttentionNotifications("default", projectorDependencies({
    sessions: [historical],
    now: "2026-08-05T12:00:00.000Z",
  }));
  assert.equal(listNotifications("default", "all").length, 0);
  assert.equal(getNotificationProjectionCursor("default", "task-completion-v1")?.cursor_at, "2026-08-05T12:00:00.000Z");

  const completed = session({
    session_id: "session-new",
    title: "Newly completed Task",
    updated_at: "2026-08-05T12:01:00.000Z",
  });
  const completedDependencies = projectorDependencies({
    sessions: [historical, completed],
    now: "2026-08-05T12:02:00.000Z",
  });
  materializeAttentionNotifications("default", completedDependencies);
  materializeAttentionNotifications("default", completedDependencies);

  const notifications = listNotifications("default", "unread");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.notification_id, "notification:task-completed:session-new");
  assert.equal(notifications[0]?.resource_type, "session");
  assert.equal(notifications[0]?.resource_id, "session-new");
  assert.equal(getNotificationProjectionCursor("default", "task-completion-v1")?.cursor_id, "session-new");

  materializeAttentionNotifications("default", projectorDependencies({
    sessions: [historical, { ...completed, archived: true }],
    now: "2026-08-05T12:03:00.000Z",
  }));
  assert.equal(listNotifications("default", "unread").length, 0);
  assert.ok(listNotifications("default", "all")[0]?.dismissed_at);
});
