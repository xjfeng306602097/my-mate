import { listApprovals } from "./approval-store.js";
import { listHumanInputs } from "./human-input-store.js";
import {
  createNotification,
  getNotificationProjectionCursor,
  listNotifications,
  saveNotificationProjectionCursor,
  updateNotificationState,
} from "./notification-store.js";
import { getRunRoute } from "./run-route-store.js";
import { listAgentDagGates, listAgentDags } from "./agent-orchestration-store.js";
import { listSessions } from "./session-store.js";

const TASK_COMPLETION_PROJECTION = "task-completion-v1";
const ATTENTION_KINDS = new Set([
  "approval_required",
  "human_input_required",
  "human_gate_required",
  "workspace_authorization_required",
]);

interface NotificationProjectorDependencies {
  listApprovals: typeof listApprovals;
  listHumanInputs: typeof listHumanInputs;
  getRunRoute: typeof getRunRoute;
  listAgentDags: typeof listAgentDags;
  listAgentDagGates: typeof listAgentDagGates;
  listSessions: typeof listSessions;
  now: () => string;
}

const defaultDependencies: NotificationProjectorDependencies = {
  listApprovals,
  listHumanInputs,
  getRunRoute,
  listAgentDags,
  listAgentDagGates,
  listSessions,
  now: () => new Date().toISOString(),
};

function compareCursor(
  left: { updated_at: string; session_id: string },
  right: { cursor_at: string; cursor_id: string },
): number {
  const timeComparison = left.updated_at.localeCompare(right.cursor_at);
  return timeComparison || left.session_id.localeCompare(right.cursor_id);
}

export function materializeAttentionNotifications(
  workspaceId: string,
  dependencyOverrides: Partial<NotificationProjectorDependencies> = {},
): void {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const sessions = dependencies.listSessions();
  const visibleSessionIds = new Set(
    sessions
      .filter((session) =>
        (session.workspace_id || "default") === workspaceId &&
        !session.archived &&
        !session.hidden
      )
      .map((session) => session.session_id),
  );
  const activeAttentionIds = new Set<string>();
  for (const approval of dependencies.listApprovals("pending")) {
    const notificationId = `notification:approval:${approval.approval_id}`;
    activeAttentionIds.add(notificationId);
    createNotification({
      notificationId,
      workspace_id: workspaceId,
      kind: "approval_required",
      title: "Approval required",
      body: approval.summary.slice(0, 1_000),
      severity: "warning",
      schedule_id: null,
      schedule_run_id: null,
      session_id: dependencies.getRunRoute(approval.run_id)?.session_id || null,
      resource_type: "approval",
      resource_id: approval.approval_id,
    });
  }
  for (const input of dependencies.listHumanInputs("pending")) {
    const notificationId = `notification:human-input:${input.input_request_id}`;
    activeAttentionIds.add(notificationId);
    createNotification({
      notificationId,
      workspace_id: workspaceId,
      kind: "human_input_required",
      title: "Input required",
      body: input.summary.slice(0, 1_000),
      severity: "warning",
      schedule_id: null,
      schedule_run_id: null,
      session_id: dependencies.getRunRoute(input.run_id)?.session_id || null,
      resource_type: "human_input",
      resource_id: input.input_request_id,
    });
  }
  for (const dag of dependencies.listAgentDags(workspaceId)) {
    if (!visibleSessionIds.has(dag.session_id)) continue;
    for (const gate of dependencies.listAgentDagGates(workspaceId, dag.dag_id).filter((item) => item.status === "pending")) {
      const workspaceAuthorization = gate.category === "workspace_authorization";
      const notificationId = `notification:agent-dag-gate:${gate.gate_id}`;
      activeAttentionIds.add(notificationId);
      createNotification({
        notificationId,
        workspace_id: workspaceId,
        kind: workspaceAuthorization ? "workspace_authorization_required" : "human_gate_required",
        title: workspaceAuthorization ? "Workspace authorization required" : "Task decision required",
        body: gate.prompt.slice(0, 1_000),
        severity: "warning",
        schedule_id: null,
        schedule_run_id: null,
        session_id: dag.session_id,
        resource_type: "agent_dag_gate",
        resource_id: gate.gate_id,
      });
    }
  }

  for (const notification of listNotifications(workspaceId, "all")) {
    if (
      ATTENTION_KINDS.has(notification.kind) &&
      notification.resource_type !== "schedule_run" &&
      !notification.dismissed_at &&
      !activeAttentionIds.has(notification.notification_id)
    ) {
      updateNotificationState(workspaceId, notification.notification_id, "dismiss");
    }
  }

  const now = dependencies.now();
  const cursor = getNotificationProjectionCursor(workspaceId, TASK_COMPLETION_PROJECTION);
  if (!cursor) {
    // Establish a release-time watermark instead of replaying every historical
    // completed Task when this projector first ships.
    for (const notification of listNotifications(workspaceId, "all")) {
      if (notification.kind === "task_completed" && !notification.dismissed_at) {
        updateNotificationState(workspaceId, notification.notification_id, "dismiss");
      }
    }
    saveNotificationProjectionCursor({
      workspaceId,
      projection: TASK_COMPLETION_PROJECTION,
      cursorAt: now,
      initializedAt: now,
      updatedAt: now,
    });
    return;
  }

  const completedSessions = sessions
    .filter((item) =>
      (item.workspace_id || "default") === workspaceId &&
      item.status === "completed" &&
      compareCursor(item, cursor) > 0
    )
    .sort((left, right) => left.updated_at.localeCompare(right.updated_at) || left.session_id.localeCompare(right.session_id));

  let nextCursorAt = cursor.cursor_at;
  let nextCursorId = cursor.cursor_id;
  for (const session of completedSessions) {
    nextCursorAt = session.updated_at;
    nextCursorId = session.session_id;
    if (session.archived || session.hidden || session.metadata?.schedule_invocation === true) continue;
    createNotification({
      notificationId: `notification:task-completed:${session.session_id}`,
      workspace_id: workspaceId,
      kind: "task_completed",
      title: "Task completed",
      body: `${session.title || "My Mate task"} is ready to review.`.slice(0, 1_000),
      severity: "success",
      schedule_id: null,
      schedule_run_id: null,
      session_id: session.session_id,
      resource_type: "session",
      resource_id: session.session_id,
    });
  }

  const visibleCompletedSessionIds = new Set(
    sessions
      .filter((item) =>
        (item.workspace_id || "default") === workspaceId &&
        item.status === "completed" &&
        !item.archived &&
        !item.hidden &&
        item.metadata?.schedule_invocation !== true
      )
      .map((item) => item.session_id),
  );
  for (const notification of listNotifications(workspaceId, "all")) {
    if (
      notification.kind === "task_completed" &&
      notification.session_id &&
      !notification.dismissed_at &&
      !visibleCompletedSessionIds.has(notification.session_id)
    ) {
      updateNotificationState(workspaceId, notification.notification_id, "dismiss");
    }
  }

  if (nextCursorAt !== cursor.cursor_at || nextCursorId !== cursor.cursor_id) {
    saveNotificationProjectionCursor({
      workspaceId,
      projection: TASK_COMPLETION_PROJECTION,
      cursorAt: nextCursorAt,
      cursorId: nextCursorId,
      updatedAt: now,
    });
  }
}
