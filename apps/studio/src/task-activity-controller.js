import {
  beginTaskWorkflowInspection,
  completeTaskWorkflowInspection,
  emptyTaskWorkflowInspection,
  failTaskWorkflowInspection,
  isTaskWorkflowInspectionCurrent,
  selectTaskActivityFilter,
  setTaskActivityExpanded,
} from "./task-activity-store.js";

function mergeAgentRunEvents(currentEvents = [], nextEvents = []) {
  return [...new Map([...currentEvents, ...nextEvents].map((event) => [
    event.event_id || `${event.sequence || ""}:${event.type || ""}`,
    event,
  ])).values()].sort((left, right) => Number(left.sequence || 0) - Number(right.sequence || 0));
}

export function createTaskActivityController(dependencies) {
  const {
    getWorkspaceDetail,
    getWorkspaceSessionId,
    getInspection,
    setInspection,
    getUi,
    setUi,
    request,
    renderTimeline,
    renderInspection,
    focusInspection = () => {},
    restoreInspectionFocus = () => {},
  } = dependencies;

  async function loadTimelineDetails({ loadMore = false } = {}) {
    const detail = getWorkspaceDetail();
    const sessionId = getWorkspaceSessionId(detail);
    const timeline = detail?.timeline_summary || {};
    if (!sessionId || timeline.loading || (!loadMore && timeline.loaded)) return;
    const workflowDags = [...(detail.agent_dags || []), ...(detail.agent_dag ? [detail.agent_dag] : [])]
      .filter((dag, index, items) => dag?.dag_id && items.findIndex((candidate) => candidate?.dag_id === dag.dag_id) === index);
    if (workflowDags.length || (detail.workflow_runs || []).length) {
      detail.timeline_summary = { loaded: true, loading: false, has_more: false, error: "" };
      renderTimeline();
      return;
    }
    const delegations = (detail.agent_delegations || []).filter((item) =>
      item.agent_run_id && (!loadMore || item.timeline_has_more === true)
    );
    detail.timeline_summary = { ...timeline, loading: true, error: "" };
    renderTimeline();
    try {
      const pages = await Promise.all(delegations.map(async (item) => {
        const afterSequence = loadMore ? Number(item.events?.at(-1)?.sequence || 0) : 0;
        const page = await request(
          `/api/agent-runs/${encodeURIComponent(item.agent_run_id)}/events?limit=100&after_sequence=${encodeURIComponent(String(afterSequence))}`,
        );
        return { item, page };
      }));
      const currentDetail = getWorkspaceDetail();
      if (!currentDetail || getWorkspaceSessionId(currentDetail) !== sessionId) return;
      for (const { item, page } of pages) {
        const current = (currentDetail.agent_delegations || []).find((candidate) =>
          candidate.agent_run_id === item.agent_run_id
        );
        if (!current) continue;
        current.events = mergeAgentRunEvents(current.events || [], page.items || []);
        current.latest_event_sequence = Math.max(
          Number(current.latest_event_sequence || 0),
          Number(page.next_after_sequence || 0),
        );
        current.timeline_has_more = page.has_more === true;
      }
      currentDetail.timeline_summary = {
        loaded: true,
        loading: false,
        has_more: (currentDetail.agent_delegations || []).some((item) => item.timeline_has_more === true),
        error: "",
      };
    } catch (error) {
      const currentDetail = getWorkspaceDetail();
      if (!currentDetail || getWorkspaceSessionId(currentDetail) !== sessionId) return;
      currentDetail.timeline_summary = {
        ...(currentDetail.timeline_summary || {}),
        loading: false,
        error: error.message || "Timeline activity could not be loaded.",
      };
    }
    renderTimeline();
  }

  async function openWorkflowInspection(dagId, { force = false } = {}) {
    const sessionId = getWorkspaceSessionId(getWorkspaceDetail());
    if (!sessionId || !dagId) return;
    const current = getInspection() || emptyTaskWorkflowInspection();
    if (!force && isTaskWorkflowInspectionCurrent(current, { sessionId, dagId }) && current.detail) {
      renderInspection();
      focusInspection();
      return;
    }
    setInspection(beginTaskWorkflowInspection(current, { sessionId, dagId }));
    renderInspection();
    focusInspection();
    try {
      const detail = await request(
        `/api/sessions/${encodeURIComponent(sessionId)}/workflow-runs/${encodeURIComponent(dagId)}`,
      );
      if (
        !isTaskWorkflowInspectionCurrent(getInspection(), { sessionId, dagId }) ||
        getWorkspaceSessionId(getWorkspaceDetail()) !== sessionId
      ) return;
      setInspection(completeTaskWorkflowInspection(getInspection(), { sessionId, dagId, detail }));
    } catch (error) {
      if (!isTaskWorkflowInspectionCurrent(getInspection(), { sessionId, dagId })) return;
      setInspection(failTaskWorkflowInspection(getInspection(), {
        sessionId,
        dagId,
        error: error.message || "Workflow details could not be loaded.",
      }));
    }
    renderInspection();
  }

  function closeWorkflowInspection() {
    setInspection(emptyTaskWorkflowInspection());
    renderInspection();
    restoreInspectionFocus();
  }

  function selectTimelineFilter(filter) {
    setUi(selectTaskActivityFilter(getUi(), filter));
    renderInspection();
  }

  function toggleTimelineItems() {
    const ui = getUi();
    setUi({ ...ui, taskTimelineExpanded: true, taskTimelineShowAll: ui?.taskTimelineShowAll !== true });
    renderInspection();
  }

  function setTimelineExpanded(expanded) {
    setUi(setTaskActivityExpanded(getUi(), expanded));
  }

  return {
    closeWorkflowInspection,
    loadTimelineDetails,
    openWorkflowInspection,
    selectTimelineFilter,
    setTimelineExpanded,
    toggleTimelineItems,
  };
}
