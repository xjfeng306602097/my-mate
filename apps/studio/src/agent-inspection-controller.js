import {
  closeAgentInspection,
  completeAgentInspection,
  failAgentInspection,
  isAgentInspectionCurrent,
  selectAgent,
  selectAgentTab,
  setAgentInspectionStream,
} from "./agent-inspection-store.js";
import { agentDelegationStatusFromEvent, compactAgentRunEvents } from "./agent-run-status-model.js";
import {
  effectiveAgentDelegationForInspection,
  resolveAgentDelegationForNode,
} from "./task-workspace-model.js";

const TERMINAL_AGENT_STATUSES = new Set(["completed", "failed", "cancelled", "blocked", "waiting_human"]);
const TERMINAL_AGENT_EVENTS = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);

function eventIdentity(event = {}) {
  return event.event_id || `${event.sequence || ""}:${event.type || ""}`;
}

export function mergeAgentInspectionEvents(current = [], incoming = [], limit = 2000) {
  const merged = new Map();
  for (const event of [...current, ...incoming]) {
    const key = eventIdentity(event);
    if (!key || key === ":") continue;
    merged.set(key, event);
  }
  return compactAgentRunEvents([...merged.values()], limit);
}

function applyInspectionPayload(item, inspection = {}) {
  item.messages = Array.isArray(inspection.messages) ? inspection.messages : [];
  item.actions = Array.isArray(inspection.actions) ? inspection.actions : [];
  if (inspection.acceptance_result) item.acceptance_result = inspection.acceptance_result;
  if (inspection.result_output && typeof inspection.result_output === "object") item.result_output = inspection.result_output;
  if (inspection.output_contract && typeof inspection.output_contract === "object") item.output_contract = inspection.output_contract;
  if (Array.isArray(inspection.acceptance_criteria)) item.acceptance_criteria = inspection.acceptance_criteria;
  if (Array.isArray(inspection.verification_steps)) item.verification_steps = inspection.verification_steps;
  if (Array.isArray(inspection.artifacts)) item.artifacts = inspection.artifacts;
  item.events = mergeAgentInspectionEvents(item.events || [], inspection.events || []);
  item.latest_event_sequence = Math.max(
    Number(inspection.latest_event_sequence || 0),
    Number(item.events.at(-1)?.sequence || 0),
  );
  item.inspection_loaded = true;
  item.inspection_events_has_more = inspection.events_has_more === true;
}

export function createAgentInspectionController(dependencies = {}) {
  const {
    getWorkspaceDetail,
    getWorkspaceSessionId,
    getInspection,
    setInspection,
    request,
    render,
    renderLive,
    renderTick,
    openSession,
  } = dependencies;
  const setIntervalFn = dependencies.setInterval || ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearIntervalFn = dependencies.clearInterval || ((id) => globalThis.clearInterval(id));
  let tickTimer = null;

  function stopTicker() {
    if (tickTimer !== null) clearIntervalFn(tickTimer);
    tickTimer = null;
  }

  // Keeps elapsed/budget timers moving while the drawer is open on a running
  // Agent. Self-cancels once the drawer closes or the Agent stops running.
  function ensureTicker() {
    if (tickTimer !== null || typeof renderTick !== "function") return;
    tickTimer = setIntervalFn(() => {
      if (!getInspection()?.nodeId || renderTick() !== true) stopTicker();
    }, 1000);
  }
  const createEventSource = dependencies.createEventSource || ((url) => new EventSource(url));
  let streamSource = null;

  function selectedIdentity() {
    const current = getInspection();
    return {
      sessionId: current?.sessionId || "",
      dagId: current?.dagId || "",
      nodeId: current?.nodeId || "",
      requestId: current?.requestId,
    };
  }

  function selectedDelegation() {
    const current = getInspection();
    if (!current?.nodeId) return null;
    return resolveAgentDelegationForNode(getWorkspaceDetail(), {
      dagId: current.dagId,
      nodeId: current.nodeId,
    });
  }

  function closeStream({ updateState = true } = {}) {
    stopTicker();
    if (streamSource) streamSource.close();
    streamSource = null;
    if (updateState) {
      const current = getInspection();
      setInspection(setAgentInspectionStream(current, selectedIdentity(), {
        status: "idle",
        runId: "",
        error: "",
      }));
    }
  }

  function setStreamState(identity, stream) {
    const current = getInspection();
    const next = setAgentInspectionStream(current, identity, stream);
    if (next !== current) setInspection(next);
  }

  function appendLiveEvent(event) {
    const item = (getWorkspaceDetail()?.agent_delegations || [])
      .find((delegation) => delegation.agent_run_id === event?.agent_run_id);
    if (!item) return false;
    item.events = mergeAgentInspectionEvents(item.events || [], [event]);
    item.latest_event_sequence = Math.max(Number(item.latest_event_sequence || 0), Number(event.sequence || 0));
    item.status = agentDelegationStatusFromEvent(item.status, event);
    if (["running", "waiting_human", "blocked", "completed", "failed", "cancelled"].includes(item.status)) {
      item.child_session_status = item.status === "blocked" ? "waiting_human" : item.status;
    }
    if (event.type === "agent.message.completed") {
      if (typeof event.payload?.text === "string" && event.payload.text.trim()) {
        item.latest_summary = event.payload.text.trim();
      }
      if (event.payload?.result && typeof event.payload.result === "object") item.latest_result = event.payload.result;
    }
    renderLive();
    ensureTicker();
    return true;
  }

  function openStream(item, identity = selectedIdentity()) {
    closeStream({ updateState: false });
    if (!isAgentInspectionCurrent(getInspection(), identity)) return;
    const effectiveItem = item ? effectiveAgentDelegationForInspection(item, getWorkspaceDetail()) : null;
    if (!effectiveItem?.agent_run_id || TERMINAL_AGENT_STATUSES.has(String(effectiveItem.status || ""))) {
      setStreamState(identity, { status: "idle", runId: "", error: "" });
      return;
    }
    const runId = effectiveItem.agent_run_id;
    const afterSequence = Number(item.latest_event_sequence || item.events?.at(-1)?.sequence || 0);
    setStreamState(identity, { status: "connecting", runId, error: "" });
    const source = createEventSource(
      `/api/agent-runs/${encodeURIComponent(runId)}/events/stream?after_sequence=${encodeURIComponent(String(afterSequence))}`,
    );
    streamSource = source;
    source.addEventListener("open", () => {
      if (streamSource !== source || !isAgentInspectionCurrent(getInspection(), identity)) return;
      setStreamState(identity, { status: "open", runId, error: "" });
      renderLive();
    });
    source.addEventListener("agent.event", (streamEvent) => {
      if (streamSource !== source || !isAgentInspectionCurrent(getInspection(), identity)) return;
      try {
        const event = JSON.parse(streamEvent.data);
        if (event?.agent_run_id !== runId) return;
        appendLiveEvent(event);
        if (TERMINAL_AGENT_EVENTS.has(String(event.type || ""))) {
          source.close();
          if (streamSource === source) streamSource = null;
          setStreamState(identity, { status: "idle", runId: "", error: "" });
          renderLive();
        }
      } catch (error) {
        setStreamState(identity, {
          status: "error",
          runId,
          error: error.message || "Agent event could not be parsed.",
        });
        renderLive();
      }
    });
    source.addEventListener("error", () => {
      if (streamSource !== source || !isAgentInspectionCurrent(getInspection(), identity)) return;
      setStreamState(identity, {
        status: "error",
        runId,
        error: "Agent activity stream is reconnecting.",
      });
      renderLive();
    });
  }

  async function loadInspection(item, identity = selectedIdentity(), { force = false } = {}) {
    if (!item || !isAgentInspectionCurrent(getInspection(), identity)) return;
    if (!item.agent_run_id) {
      setInspection(completeAgentInspection(getInspection(), identity));
      renderLive();
      return;
    }
    if (item.inspection_loaded && !force && !item.inspection_events_has_more) {
      setInspection(completeAgentInspection(getInspection(), identity));
      openStream(item, identity);
      renderLive();
      return;
    }
    try {
      const inspection = await request(
        `/api/agent-runs/${encodeURIComponent(item.agent_run_id)}/inspection?message_limit=20&action_limit=100&event_limit=500`,
      );
      const current = resolveAgentDelegationForNode(getWorkspaceDetail(), identity);
      if (
        !isAgentInspectionCurrent(getInspection(), identity) ||
        getWorkspaceSessionId(getWorkspaceDetail()) !== identity.sessionId ||
        !current ||
        current.agent_run_id !== item.agent_run_id
      ) return;
      applyInspectionPayload(current, inspection);
      let cursor = Number(inspection.latest_event_sequence || 0);
      for (let page = 0; current.inspection_events_has_more && page < 20; page += 1) {
        const result = await request(`/api/agent-runs/${encodeURIComponent(item.agent_run_id)}/events?limit=500&after_sequence=${cursor}`);
        const selected = resolveAgentDelegationForNode(getWorkspaceDetail(), identity);
        if (!isAgentInspectionCurrent(getInspection(), identity) ||
          getWorkspaceSessionId(getWorkspaceDetail()) !== identity.sessionId || selected?.agent_run_id !== item.agent_run_id) return;
        selected.events = mergeAgentInspectionEvents(selected.events, result.items || []);
        const next = Number(result.next_after_sequence || result.items?.at(-1)?.sequence || cursor);
        selected.latest_event_sequence = Math.max(Number(selected.latest_event_sequence || 0), next);
        selected.inspection_events_has_more = result.has_more === true && next > cursor;
        current.inspection_events_has_more = selected.inspection_events_has_more;
        cursor = next;
        renderLive();
      }
      setInspection(completeAgentInspection(getInspection(), identity));
      openStream(resolveAgentDelegationForNode(getWorkspaceDetail(), identity), identity);
    } catch (error) {
      if (!isAgentInspectionCurrent(getInspection(), identity)) return;
      setInspection(failAgentInspection(
        getInspection(),
        identity,
        error.message || "Agent history could not be loaded.",
      ));
      const current = resolveAgentDelegationForNode(getWorkspaceDetail(), identity);
      if (current?.agent_run_id === item.agent_run_id) openStream(current, identity);
    }
    renderLive();
  }

  function openInspection(dagId, nodeId, options = {}) {
    if (!nodeId) return;
    const detail = getWorkspaceDetail();
    const sessionId = getWorkspaceSessionId(detail);
    if (!sessionId) return;
    const current = getInspection();
    const sameSelection = current?.sessionId === sessionId && current?.dagId === dagId && current?.nodeId === nodeId;
    if (sameSelection && current.status === "loading" && options.force !== true) {
      render();
      return;
    }
    closeStream({ updateState: false });
    const next = selectAgent(current, { sessionId, dagId, nodeId });
    setInspection(next);
    render();
    const item = resolveAgentDelegationForNode(detail, { dagId, nodeId });
    if (!item) {
      setInspection(failAgentInspection(next, next, "Agent work could not be found for this Workflow step."));
      renderLive();
      return;
    }
    ensureTicker();
    void loadInspection(item, next, options);
  }

  function retryInspection() {
    const current = getInspection();
    if (!current?.nodeId) return;
    openInspection(current.dagId, current.nodeId, { force: true });
  }

  function closeInspection() {
    closeStream({ updateState: false });
    setInspection(closeAgentInspection(getInspection()));
    render();
  }

  function selectTab(tab) {
    setInspection(selectAgentTab(getInspection(), tab));
    render();
  }

  async function openFullTask(sessionId) {
    if (!sessionId) return;
    closeStream({ updateState: false });
    setInspection(closeAgentInspection(getInspection()));
    await openSession(sessionId);
  }

  async function openConversation(dagId, nodeId) {
    const item = resolveAgentDelegationForNode(getWorkspaceDetail(), { dagId, nodeId });
    if (item?.child_session_id) return openFullTask(item.child_session_id);
    openInspection(dagId, nodeId);
  }

  function refreshSelected() {
    const current = getInspection();
    if (!current?.nodeId) return;
    const item = selectedDelegation();
    if (!item) return;
    const effectiveItem = effectiveAgentDelegationForInspection(item, getWorkspaceDetail());
    if (
      effectiveItem?.agent_run_id &&
      effectiveItem.agent_run_id !== current.streamRunId &&
      item.inspection_loaded !== false &&
      !TERMINAL_AGENT_STATUSES.has(String(effectiveItem.status || ""))
    ) openStream(item, selectedIdentity());
    renderLive();
    ensureTicker();
  }

  return {
    appendLiveEvent,
    closeInspection,
    closeStream,
    loadInspection,
    openFullTask,
    openConversation,
    openInspection,
    openStream,
    refreshSelected,
    retryInspection,
    selectTab,
  };
}
