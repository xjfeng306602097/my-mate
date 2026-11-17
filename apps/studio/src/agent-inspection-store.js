export const AGENT_INSPECTION_TABS = Object.freeze(["conversation", "outputs"]);

export function emptyAgentInspectionState() {
  return {
    sessionId: "",
    dagId: "",
    nodeId: "",
    tab: "conversation",
    status: "idle",
    error: "",
    requestId: 0,
    streamStatus: "idle",
    streamRunId: "",
    streamError: "",
  };
}

function identityMatches(current, identity = {}) {
  return Boolean(
    current &&
    current.sessionId === identity.sessionId &&
    current.dagId === identity.dagId &&
    current.nodeId === identity.nodeId &&
    (identity.requestId === undefined || current.requestId === identity.requestId),
  );
}

export function selectAgent(current, { sessionId = "", dagId = "", nodeId = "" } = {}) {
  const nextRequestId = Number(current?.requestId || 0) + 1;
  const sameSelection = current?.sessionId === sessionId && current?.dagId === dagId && current?.nodeId === nodeId;
  return {
    ...emptyAgentInspectionState(),
    sessionId,
    dagId,
    nodeId,
    tab: sameSelection && AGENT_INSPECTION_TABS.includes(current?.tab) ? current.tab : "conversation",
    status: nodeId ? "loading" : "idle",
    requestId: nextRequestId,
  };
}

export function selectAgentTab(current, tab = "conversation") {
  return {
    ...current,
    tab: AGENT_INSPECTION_TABS.includes(tab) ? tab : "conversation",
  };
}

export function completeAgentInspection(current, identity = {}) {
  if (!identityMatches(current, identity)) return current;
  return { ...current, status: "ready", error: "" };
}

export function failAgentInspection(current, identity = {}, error = "Agent history could not be loaded.") {
  if (!identityMatches(current, identity)) return current;
  return { ...current, status: "error", error: error || "Agent history could not be loaded." };
}

export function setAgentInspectionStream(current, identity = {}, stream = {}) {
  if (!identityMatches(current, identity)) return current;
  return {
    ...current,
    streamStatus: stream.status || "idle",
    streamRunId: stream.runId || "",
    streamError: stream.error || "",
  };
}

export function closeAgentInspection(current) {
  return {
    ...emptyAgentInspectionState(),
    requestId: Number(current?.requestId || 0) + 1,
  };
}

export function isAgentInspectionCurrent(current, identity = {}) {
  return identityMatches(current, identity);
}
