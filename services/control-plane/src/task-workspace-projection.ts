import type {
  AgentDagRecord,
  AgentDelegationProjection,
  BrowserDebugSummaryProjection,
  BrowserPreviewSessionProjection,
  ConversationActionRecord,
  MissionSpecSummary,
  SessionRecord,
  TaskGuideStepProjection,
  TaskGuideStepStatus,
} from "./types.js";
import { taskChecklistGuideSteps } from "./task-checklist.js";

function bounded(value: unknown, limit = 280): string {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ").slice(0, limit) : "";
}

function guideStatus(value: unknown): TaskGuideStepStatus {
  const status = String(value || "").toLowerCase();
  if (["running", "dispatching", "started"].includes(status)) return "working";
  if (["waiting", "waiting_human", "blocked", "pending_approval"].includes(status)) return "waiting_human";
  if (["completed", "succeeded", "success"].includes(status)) return "completed";
  if (["failed", "error"].includes(status)) return "failed";
  if (["skipped", "cancelled"].includes(status)) return "skipped";
  return "queued";
}

export function projectAgentTaskChangedFiles(input: {
  taskId: string;
  pathClaims?: Record<string, { agent_task_id?: string | null }> | null;
  files?: Array<{
    relative_path: string;
    kind: "added" | "modified" | "deleted";
    added_lines?: number;
    deleted_lines?: number;
    change_set_id?: string | null;
  }>;
  changeSetId?: string | null;
}): AgentDelegationProjection["changed_files"] {
  const files = new Map((input.files || []).map((file) => [file.relative_path, file]));
  return Object.entries(input.pathClaims || {}).flatMap(([relativePath, claim]) => {
    if (claim.agent_task_id !== input.taskId) return [];
    const projected = files.get(relativePath);
    return [{
      relative_path: relativePath,
      kind: projected?.kind || "modified",
      added_lines: projected?.added_lines || 0,
      deleted_lines: projected?.deleted_lines || 0,
      change_set_id: projected?.change_set_id || input.changeSetId || null,
    }];
  });
}

export function projectTaskGuide(input: {
  dag?: AgentDagRecord | null;
  dags?: AgentDagRecord[];
  delegations?: AgentDelegationProjection[];
  missionSpec?: MissionSpecSummary | null;
  session: SessionRecord;
  checkpoint?: { status?: string; next_action?: string | null } | null;
  actions?: ConversationActionRecord[];
}): TaskGuideStepProjection[] {
  const dags = input.dags?.length ? input.dags : input.dag ? [input.dag] : [];
  if (dags.some((dag) => dag.nodes?.length)) {
    const delegationKey = (dagId: string, nodeId: string): string => `${dagId}:${nodeId}`;
    const delegations = new Map((input.delegations || []).map((item) => [
      delegationKey(item.dag_id, item.node_id),
      item,
    ]));
    const delegationFor = (dagId: string, nodeId: string): AgentDelegationProjection | undefined => {
      const exact = delegations.get(delegationKey(dagId, nodeId));
      if (exact) return exact;
      const matches = (input.delegations || []).filter((item) => item.node_id === nodeId);
      return matches.length === 1 ? matches[0] : undefined;
    };
    return dags.flatMap((dag) => dag.nodes.map((node) => {
      const delegation = delegationFor(dag.dag_id, node.node_id);
      const status = guideStatus(delegation?.status || node.status);
      const blockedReason = status === "waiting_human" || status === "failed"
        ? bounded(delegation?.latest_summary || node.metadata?.blocked_reason || node.metadata?.error)
        : "";
      return {
        dag_id: dag.dag_id,
        step_id: node.node_id,
        title: bounded(node.name || delegation?.objective || "Agent task", 160),
        status,
        summary: bounded(delegation?.latest_summary || delegation?.objective || node.metadata?.summary || node.name),
        ...(delegation?.agent_name ? { agent_name: bounded(delegation.agent_name, 120) } : {}),
        output_count: delegation?.artifacts?.length || 0,
        changed_file_count: delegation?.changed_files?.length || 0,
        acceptance_status: delegation?.acceptance_result?.status || "pending",
        ...(delegation?.child_session_id ? { child_session_id: delegation.child_session_id } : {}),
        ...(blockedReason ? { blocked_reason: blockedReason } : {}),
      };
    }));
  }

  // Direct work the Main Agent broke into a checklist shows those steps.
  const checklist = taskChecklistGuideSteps(input.session);
  const activeDirectAction = (input.actions || []).some((action) =>
    action.status === "running" || action.status === "pending_approval",
  );
  const directExecutionTerminal = !activeDirectAction && (
    ["completed", "succeeded", "success"].includes(String(input.session.status || "").toLowerCase()) ||
    ["completed", "succeeded", "success"].includes(String(input.checkpoint?.status || "").toLowerCase())
  );
  const projectedChecklist = directExecutionTerminal
    ? checklist.map((step) => ["working", "queued"].includes(step.status) ? { ...step, status: "completed" as const } : step)
    : checklist;
  const checkpointStatus = guideStatus(input.checkpoint?.status || input.session.status);
  const objective = bounded(input.missionSpec?.objective || input.session.current_goal || input.session.title, 160) || "Complete task objective";
  const steps: TaskGuideStepProjection[] = projectedChecklist.length ? projectedChecklist : [{
    step_id: "direct-objective",
    title: objective,
    status: checkpointStatus,
    summary: bounded(input.checkpoint?.next_action || input.missionSpec?.sourceBrief || objective),
    output_count: 0,
  }];
  const latestAction = [...(input.actions || [])].reverse().find((action) =>
    action.status === "pending_approval" || (!checklist.length && action.status === "running"));
  if (latestAction) {
    steps.push({
      step_id: `action:${latestAction.action_id}`,
      title: bounded(latestAction.tool_name.replaceAll("_", " "), 160),
      status: guideStatus(latestAction.status),
      summary: latestAction.status === "pending_approval" ? "Waiting for your approval." : "Operation is in progress.",
      output_count: 0,
      ...(latestAction.status === "pending_approval" ? { blocked_reason: "User approval is required." } : {}),
    });
  }
  return projectedChecklist.length ? steps : steps.slice(0, 3);
}

export function projectBrowserDebugSummary(
  previews: BrowserPreviewSessionProjection[],
  actions: ConversationActionRecord[],
): BrowserDebugSummaryProjection | null {
  const browserActions = actions.filter((action) => action.tool_name.startsWith("browser_"));
  const activePreview = previews.find((preview) => preview.status !== "closed") || previews[0] || null;
  if (!activePreview && !browserActions.length) return null;
  let consoleErrors = activePreview?.console_error_count || 0;
  let consoleWarnings = activePreview?.console_warning_count || 0;
  let networkFailures = activePreview?.network_failure_count || 0;
  let viewport: "desktop" | "mobile" | null = activePreview?.viewport || null;
  for (const action of browserActions) {
    const result = action.result || {};
    if (action.tool_name === "browser_console" && Array.isArray(result.items)) {
      consoleErrors = Math.max(consoleErrors, result.items.filter((item) => item && typeof item === "object" && (item as { level?: unknown }).level === "error").length);
      consoleWarnings = Math.max(consoleWarnings, result.items.filter((item) => item && typeof item === "object" && (item as { level?: unknown }).level === "warning").length);
    }
    if (action.tool_name === "browser_network_failures" && Array.isArray(result.items)) networkFailures = Math.max(networkFailures, result.items.length);
    if (action.tool_name === "browser_set_viewport" && (result.viewport === "desktop" || result.viewport === "mobile")) viewport = result.viewport;
  }
  return {
    preview_session_id: activePreview?.preview_session_id || null,
    action_count: browserActions.length,
    console_error_count: consoleErrors,
    console_warning_count: consoleWarnings,
    network_failure_count: networkFailures,
    viewport,
    latest_action_at: browserActions.at(-1)?.updated_at || activePreview?.updated_at || null,
  };
}
