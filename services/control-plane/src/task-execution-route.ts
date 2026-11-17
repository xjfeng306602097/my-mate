import type {
  AgentDagRecord,
  SessionRecord,
  TaskCheckpointRecord,
  TaskExecutionRoutePreference,
  TaskExecutionRoutePreferenceInput,
} from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";

const MODES = new Set(["auto", "direct", "workflow", "template"]);
const SOURCES = new Set(["default", "user", "library", "command"]);

export function isTaskExecutionRoutePreferenceInput(value: unknown): value is TaskExecutionRoutePreferenceInput {
  if (!isPlainObject(value) || !MODES.has(String(value.mode))) return false;
  if (value.mode === "template" && (typeof value.template_id !== "string" || !value.template_id.trim())) return false;
  if (value.template_id !== undefined && value.template_id !== null && typeof value.template_id !== "string") return false;
  if (value.template_version !== undefined && value.template_version !== null && (!Number.isInteger(value.template_version) || Number(value.template_version) < 1)) return false;
  if (value.source !== undefined && !SOURCES.has(String(value.source))) return false;
  if (value.reason !== undefined && value.reason !== null && typeof value.reason !== "string") return false;
  return true;
}

export function normalizeTaskExecutionRoutePreference(
  input?: TaskExecutionRoutePreferenceInput | null,
): TaskExecutionRoutePreference {
  const mode = input?.mode === "direct" || input?.mode === "workflow" || input?.mode === "template" ? input.mode : "auto";
  return {
    schema_version: 1,
    mode,
    template_id: mode === "template" ? input?.template_id?.trim() || null : null,
    template_version: mode === "template" && Number.isInteger(input?.template_version)
      ? Number(input?.template_version)
      : null,
    source: input?.source === "user" || input?.source === "library" || input?.source === "command"
      ? input.source
      : "default",
    reason: typeof input?.reason === "string" ? input.reason.trim() || null : null,
    updated_at: nowIso(),
  };
}

export function getTaskExecutionRoutePreference(session: SessionRecord): TaskExecutionRoutePreference {
  const stored = isPlainObject(session.metadata?.task_execution_route)
    ? session.metadata.task_execution_route
    : null;
  return isTaskExecutionRoutePreferenceInput(stored)
    ? {
        ...normalizeTaskExecutionRoutePreference(stored),
        updated_at: typeof stored.updated_at === "string" ? stored.updated_at : session.updated_at,
      }
    : normalizeTaskExecutionRoutePreference();
}

export function setTaskExecutionRoutePreference(
  session: SessionRecord,
  input: TaskExecutionRoutePreferenceInput,
  template?: { name?: string | null; version?: number | null } | null,
): TaskExecutionRoutePreference {
  const preference = normalizeTaskExecutionRoutePreference(input);
  const routeState = isPlainObject(session.metadata?.mission_route_state)
    ? session.metadata.mission_route_state
    : {};
  session.metadata = {
    ...session.metadata,
    task_execution_route: preference,
    mission_route_state: {
      ...routeState,
      selected_template_id: preference.template_id,
      selected_template_name: preference.mode === "template"
        ? template?.name?.trim() || preference.template_id
        : null,
      selected_template_version: preference.mode === "template"
        ? template?.version || preference.template_version
        : null,
      selection_source: preference.source,
      selection_reason: preference.reason,
    },
  };
  session.updated_at = preference.updated_at;
  return preference;
}

export function taskExecutionRouteLocked(
  session: SessionRecord,
  execution: { dagStatus?: AgentDagRecord["status"]; checkpointStatus?: TaskCheckpointRecord["status"] } = {},
): boolean {
  return Boolean(
    session.active_run_ids.length ||
    ["running", "waiting_human", "failed", "cancelled"].includes(session.status) ||
    ["running", "waiting_human", "paused", "failed", "cancelled"].includes(execution.dagStatus || "") ||
    ["in_progress", "resumable", "waiting_human", "failed"].includes(execution.checkpointStatus || "") ||
    (session.status !== "completed" && (session.confirmed_proposal_id || session.latest_run_id)),
  );
}

export interface TaskExecutionRouteOrchestrationResult {
  preference: TaskExecutionRoutePreference;
  upgraded_from_direct: boolean;
  upgrade_action: string | null;
}

export function assertTaskExecutionRouteAllowsOrchestration(
  session: SessionRecord,
  action: string,
): TaskExecutionRouteOrchestrationResult {
  const preference = getTaskExecutionRoutePreference(session);
  if (preference.mode !== "direct") {
    return { preference, upgraded_from_direct: false, upgrade_action: null };
  }

  const upgraded = setTaskExecutionRoutePreference(session, {
    mode: "auto",
    source: "command",
    reason: `Automatically enabled for ${action}; the request requires a durable workflow.`,
  });
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  session.metadata = {
    ...metadata,
    task_execution_route_auto_upgrade: {
      from_mode: "direct",
      to_mode: "auto",
      action,
      upgraded_at: upgraded.updated_at,
      user_selected_mode: "direct",
    },
  };
  return { preference: upgraded, upgraded_from_direct: true, upgrade_action: action };
}
