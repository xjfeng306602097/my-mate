export const TASK_ACTIVITY_FILTERS = Object.freeze([
  "all",
  "conversation",
  "workflows",
  "agents",
  "tools",
  "files",
  "decisions",
]);

export function emptyTaskWorkflowInspection() {
  return {
    sessionId: "",
    dagId: "",
    detail: null,
    loading: false,
    error: "",
  };
}

export function normalizeTaskActivityFilter(value) {
  return TASK_ACTIVITY_FILTERS.includes(value) ? value : "all";
}

export function selectTaskActivityFilter(ui = {}, filter = "all") {
  return {
    ...ui,
    taskTimelineFilter: normalizeTaskActivityFilter(filter),
    taskTimelineExpanded: true,
    taskTimelineShowAll: false,
  };
}

export function setTaskActivityExpanded(ui = {}, expanded) {
  return {
    ...ui,
    taskTimelineExpanded: expanded === true,
  };
}

export function beginTaskWorkflowInspection(current, { sessionId, dagId }) {
  const sameRun = current?.sessionId === sessionId && current?.dagId === dagId;
  return {
    sessionId,
    dagId,
    detail: sameRun ? current.detail || null : null,
    loading: true,
    error: "",
  };
}

export function isTaskWorkflowInspectionCurrent(current, { sessionId, dagId }) {
  return current?.sessionId === sessionId && current?.dagId === dagId;
}

export function completeTaskWorkflowInspection(current, { sessionId, dagId, detail }) {
  if (!isTaskWorkflowInspectionCurrent(current, { sessionId, dagId })) return current;
  return { sessionId, dagId, detail, loading: false, error: "" };
}

export function failTaskWorkflowInspection(current, { sessionId, dagId, error }) {
  if (!isTaskWorkflowInspectionCurrent(current, { sessionId, dagId })) return current;
  return {
    ...current,
    loading: false,
    error: error || "Workflow details could not be loaded.",
  };
}
