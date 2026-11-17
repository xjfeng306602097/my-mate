import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { getWorkspace, getWorkspaceMember } from "./workspace-store.js";
import { getSession, saveSession } from "./session-store.js";
import { createNotification, getNotification, reopenNotification, updateNotificationState } from "./notification-store.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import { getAgentRun, normalizeAgentBindingSnapshot, saveAgentRun } from "./agent-runtime-store.js";
import { enqueueScheduleExecution, getScheduleExecution, type ScheduleExecution } from "./user-schedule-execution-store.js";
import { getUserSchedule, listLegacyUserScheduleRuns, type ScheduleAutonomyMode, type UserScheduleRecord, type UserScheduleRunRecord } from "./user-schedule-store.js";
import { getRequestAuthContext } from "./request-security.js";
import { scheduledConversationToolNames } from "./conversation-tools.js";
import { getProviderConnection, hasVerifiedProviderModel, providerModelVerification } from "./provider-connection-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import type { ConversationStreamTurnInput } from "./app.js";
import type { AgentBindingSnapshot, SessionRecord } from "./types.js";

export function effectiveScheduleAutonomy(current: unknown, requested: ScheduleAutonomyMode): ScheduleAutonomyMode {
  const modes: ScheduleAutonomyMode[] = ["review_first", "assisted", "autopilot"];
  const rank = modes.includes(current as ScheduleAutonomyMode) ? modes.indexOf(current as ScheduleAutonomyMode) : 1;
  return modes[Math.min(rank, modes.indexOf(requested))] || "assisted";
}

export function assertScheduledProviderBinding(schedule: UserScheduleRecord): void {
  const binding = schedule.agent_binding_snapshot;
  if (!binding) return;
  const connection = getProviderConnection(binding.provider_connection_id);
  if (!connection || connection.status !== "active" || !hasVerifiedProviderModel(connection) || providerModelVerification(connection, binding.model)?.status !== "verified") {
    throw Object.assign(new Error("The pinned Agent Provider Connection is no longer verified."), { code: "agent_binding_drift" });
  }
}

export function assertScheduledExecutionScope(session: SessionRecord, entry = typeof session.metadata.schedule_run_id === "string"
  ? getScheduleExecution(session.workspace_id || "default", session.metadata.schedule_run_id) : null): asserts entry is ScheduleExecution {
  if (!entry || entry.run.session_id !== session.session_id || entry.run.schedule_id !== session.metadata.schedule_id
    || session.archived || session.hidden || entry.run.status === "cancelled" || entry.run.cancel_requested_at) {
    throw Object.assign(new Error("The saved schedule execution does not authorize this conversation."), { code: "schedule_execution_scope_invalid" });
  }
}

/** All turn entry points, including recovery, retain the accepted schedule ceiling. */
export function scheduledConversationPolicy(session: SessionRecord, input: ConversationStreamTurnInput): {
  context: RequestAuthContext; input: ConversationStreamTurnInput;
} | null {
  if (session.metadata.schedule_invocation !== true) return null;
  let entry = typeof session.metadata.schedule_run_id === "string"
    ? getScheduleExecution(session.workspace_id || "default", session.metadata.schedule_run_id) : null;
  if (!entry && typeof session.metadata.schedule_id === "string" && /^[A-Za-z0-9_-]+$/u.test(session.metadata.schedule_id)) {
    const schedule = getUserSchedule(session.workspace_id || "default", session.metadata.schedule_id);
    // ponytail: one-time legacy import scans one schedule; index by run ID if imports become large.
    const legacy = schedule && listLegacyUserScheduleRuns(schedule.workspace_id, schedule.schedule_id, 2_147_483_647)
      .find(run => run.run_id === session.metadata.schedule_run_id && run.session_id === session.session_id && run.workspace_id === schedule.workspace_id);
    if (schedule && legacy && !session.archived && !session.hidden) {
      const snapshot = { ...schedule,
        provider_connection_id: typeof session.metadata.conversation_provider_connection_id === "string" ? session.metadata.conversation_provider_connection_id : schedule.provider_connection_id,
        model: typeof session.metadata.conversation_model === "string" ? session.metadata.conversation_model : schedule.model,
        agent_binding_snapshot: session.metadata.agent_binding_snapshot ? normalizeAgentBindingSnapshot(session.metadata.agent_binding_snapshot as AgentBindingSnapshot) : schedule.agent_binding_snapshot };
      authorizeScheduledExecution(snapshot, getRequestAuthContext()); assertScheduledProviderBinding(snapshot);
      const checkpoint = getLatestTaskCheckpoint(session.session_id, schedule.workspace_id);
      const recoverable = checkpoint?.status === "resumable" || checkpoint?.status === "in_progress" || checkpoint?.status === "waiting_human";
      entry = enqueueScheduleExecution({ schedule: snapshot, scheduledFor: legacy.scheduled_for, occurrenceKey: `due:${legacy.scheduled_for}`,
        context: getRequestAuthContext(), legacyRun: recoverable ? { ...legacy, status: checkpoint.status === "waiting_human" ? "waiting_human" : "recovery_required", finished_at: null } : legacy });
    }
  }
  assertScheduledExecutionScope(session, entry);
  const current = getUserSchedule(entry.run.workspace_id, entry.run.schedule_id);
  const context = authorizeScheduledExecution(entry.schedule, entry.context);
  const caller = getRequestAuthContext();
  if (caller) {
    const currentContext = authorizeScheduledExecution(entry.schedule, caller);
    context.permissions = context.permissions.filter(permission => currentContext.permissions.includes(permission));
  }
  assertScheduledProviderBinding(entry.schedule);
  const mode = effectiveScheduleAutonomy(session.metadata.autonomy_mode, effectiveScheduleAutonomy(current?.autonomy_mode ?? entry.schedule.autonomy_mode,
    effectiveScheduleAutonomy(entry.schedule.permission_snapshot.autonomy_mode,
      effectiveScheduleAutonomy(entry.schedule.agent_binding_snapshot?.autonomy_ceiling || entry.schedule.autonomy_mode, entry.schedule.autonomy_mode))));
  if (session.metadata.autonomy_mode !== mode) {
    session.metadata.autonomy_mode = mode; saveSession(session);
  }
  const allowed = scheduledConversationToolNames(entry.run.workspace_id, mode)
    .filter(name => !input.allowedToolNames || input.allowedToolNames.includes(name));
  const completion = input.completionContext;
  const deadline = AbortSignal.timeout(entry.schedule.concurrency_policy.max_runtime_seconds * 1_000);
  return { context, input: { ...input, allowedToolNames: allowed, onDesktopCapability: undefined,
    providerConnectionId: entry.schedule.agent_binding_snapshot ? undefined : entry.schedule.provider_connection_id || undefined,
    model: entry.schedule.agent_binding_snapshot ? undefined : entry.schedule.model || undefined,
    signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline,
    ...(completion ? { completionContext: { ...completion, capability_projection: { ...completion.capability_projection,
      allowed_tool_names: allowed.filter(name => !completion.capability_projection.allowed_tool_names || completion.capability_projection.allowed_tool_names.includes(name)) } } } : {}) } };
}

export function authorizeScheduledExecution(schedule: UserScheduleRecord, caller: RequestAuthContext | null): RequestAuthContext {
  const workspace = getWorkspace(schedule.workspace_id);
  const member = getWorkspaceMember(schedule.workspace_id, schedule.created_by);
  if (workspace?.status !== "active" || member?.status !== "active") {
    throw Object.assign(new Error("The schedule owner no longer has access to this workspace."), { code: "schedule_authorization_revoked" });
  }
  const captured = schedule.permission_snapshot.request_context;
  let permissions = ROLE_PERMISSIONS[member.role].filter(permission => !captured || captured.permissions.includes(permission));
  if (caller) {
    const actor = getWorkspaceMember(schedule.workspace_id, caller.principal.principal_id);
    if (caller.selected_workspace.workspace_id !== schedule.workspace_id || actor?.status !== "active") {
      throw Object.assign(new Error("The submitting identity no longer has workspace access."), { code: "schedule_authorization_revoked" });
    }
    permissions = permissions.filter(permission => ROLE_PERMISSIONS[actor.role].includes(permission) && caller.permissions.includes(permission));
  }
  if (!permissions.includes("mission.edit")) {
    throw Object.assign(new Error("The schedule no longer has permission to execute tasks."), { code: "schedule_authorization_revoked" });
  }
  const membership = { workspace_id: workspace.workspace_id, workspace_name: workspace.name, role: member.role };
  return { schema_version: 1, principal: { principal_id: schedule.created_by, display_name: member.display_name,
    principal_type: "service" }, memberships: [membership], selected_workspace: membership, permissions,
    auth_method: captured?.auth_method || caller?.auth_method || "development", issued_at: new Date().toISOString(),
    request_id: `schedule:${schedule.schedule_id}` };
}

export function scheduledExecutionStatus(entry: ScheduleExecution): UserScheduleRunRecord["status"] {
  if (!entry.run.session_id) return "recovery_required";
  const session = getSession(entry.run.session_id);
  if (!session || (session.workspace_id || "default") !== entry.run.workspace_id
    || (session.metadata.schedule_run_id && session.metadata.schedule_run_id !== entry.run.run_id)) return "recovery_required";
  if (session.status === "cancelled") return "cancelled";
  const checkpoint = getLatestTaskCheckpoint(session.session_id, entry.run.workspace_id);
  if (checkpoint?.status === "resumable") return "recovery_required";
  if (checkpoint?.status === "waiting_human" || session.status === "waiting_human") return "waiting_human";
  if (session.status === "failed") return "failed";
  if (session.status === "completed" && (!checkpoint || checkpoint.status === "completed")) return "completed";
  if (checkpoint?.status === "failed") return "recovery_required";
  if (checkpoint?.status === "in_progress" && !isConversationTurnLeaseActive(getConversationTurnLease(entry.run.workspace_id, session.session_id))) return "recovery_required";
  if (checkpoint?.status === "in_progress") return "running";
  return entry.run.status === "recovery_required" || !["running", "planning", "queued", "ready_to_run"].includes(session.status) ? "recovery_required" : "running";
}

export function notifyScheduledExecution(entry: ScheduleExecution): void {
  const status = entry.run.status;
  for (const previous of ["waiting_human", "recovery_required"]) {
    if (previous === status) continue;
    const id = `notification:schedule:${entry.run.run_id}:${previous}`;
    if (getNotification(entry.run.workspace_id, id)) updateNotificationState(entry.run.workspace_id, id, "dismiss");
  }
  if (!["completed", "failed", "waiting_human", "recovery_required"].includes(status)) return;
  const attention = status === "waiting_human" || status === "recovery_required";
  createNotification({ notificationId: `notification:schedule:${entry.run.run_id}:${status}`,
    workspace_id: entry.run.workspace_id, kind: attention ? "human_input_required" : status === "failed" ? "schedule_failed" : "schedule_completed",
    title: `${entry.schedule.name} ${attention ? "needs attention" : status}`,
    body: entry.run.error_message || (attention ? "Review the saved task to continue." : "The scheduled task reached its terminal execution state."),
    severity: attention ? "warning" : status === "failed" ? "error" : "success", schedule_id: entry.run.schedule_id,
    schedule_run_id: entry.run.run_id, session_id: entry.run.session_id, resource_type: "schedule_run", resource_id: entry.run.run_id });
  if (attention) reopenNotification(entry.run.workspace_id, `notification:schedule:${entry.run.run_id}:${status}`);
}

export function synchronizeScheduleAgentRun(entry: ScheduleExecution): void {
  if (!entry.run.agent_run_id) return;
  const run = getAgentRun(entry.run.agent_run_id);
  if (!run || run.workspace_id !== entry.run.workspace_id || run.schedule_run_id !== entry.run.run_id) return;
  run.status = entry.run.status === "recovery_required" ? "waiting_human" : entry.run.status === "queued" ? "running" : entry.run.status;
  run.finished_at = entry.run.finished_at;
  run.error_code = entry.run.error_code;
  run.error_message = entry.run.error_message;
  saveAgentRun(run);
}
