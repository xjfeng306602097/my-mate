import { taskWorkbenchRegistry } from "./task-workbench-registry.js";

function sessionKey(value) {
  return String(value || "").trim();
}

function statusValue(value) {
  return value == null ? "" : String(value);
}

function normalizedProcessStatus(value) {
  const status = statusValue(value).toLowerCase();
  if (["started", "running", "working", "dispatching", "in_progress"].includes(status)) return "running";
  if (["succeeded", "success", "completed"].includes(status)) return "completed";
  if (["waiting", "waiting_human", "blocked", "pending_approval"].includes(status)) return "waiting_human";
  if (["error", "failed"].includes(status)) return "failed";
  if (["cancelled", "canceled"].includes(status)) return "cancelled";
  if (["queued", "accepted", "pending", "ready"].includes(status)) return "queued";
  if (status === "skipped") return "skipped";
  return "";
}

function dagEntries(detail) {
  const dags = Array.isArray(detail?.agent_dags) && detail.agent_dags.length
    ? detail.agent_dags
    : detail?.agent_dag ? [detail.agent_dag] : [];
  return dags.filter((dag) => dag && typeof dag === "object");
}

function processIdentity({ dagId = "", nodeId = "", agentRunId = "" } = {}) {
  return agentRunId ? `run:${agentRunId}` : `dag:${dagId}:node:${nodeId}`;
}

/**
 * Read-only projection for Workflow's DAG/AgentRun summary. It is data for
 * the execution view, not a navigable Workspace route. It never transitions
 * a process: status and identity are copied from the durable DAG/AgentRun
 * snapshot supplied by the caller. In particular, an absent status remains
 * empty instead of being invented as queued or running.
 */
export function projectTaskWorkbenchProcesses(detail = {}) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  const agentRuns = Array.isArray(detail?.agent_runs) ? detail.agent_runs : [];
  const runsById = new Map(agentRuns.map((run) => [String(run?.agent_run_id || run?.run_id || ""), run]));
  const delegationFor = (dagId, nodeId) => {
    const matches = delegations.filter((item) => String(item?.node_id || "") === String(nodeId || ""));
    return delegations.find((item) => String(item?.dag_id || "") === String(dagId || "") && String(item?.node_id || "") === String(nodeId || ""))
      || (matches.length === 1 ? matches[0] : null);
  };
  const projected = [];
  const seenDelegations = new Set();
  const seenRuns = new Set();

  for (const dag of dagEntries(detail)) {
    const dagId = String(dag?.dag_id || "");
    for (const node of Array.isArray(dag?.nodes) ? dag.nodes : []) {
      const nodeId = String(node?.node_id || "");
      if (!nodeId) continue;
      const delegation = delegationFor(dagId, nodeId);
      if (delegation) seenDelegations.add(delegation);
      const agentRunId = String(delegation?.agent_run_id || delegation?.run_id || node?.agent_run_id || node?.run_id || "");
      const run = runsById.get(agentRunId) || null;
      if (agentRunId) seenRuns.add(agentRunId);
      const rawStatus = statusValue(node?.status) || statusValue(run?.status) || statusValue(delegation?.status);
      projected.push(Object.freeze({
        id: processIdentity({ dagId, nodeId, agentRunId }),
        dagId,
        nodeId,
        agentRunId,
        title: String(node?.name || delegation?.agent_name || delegation?.objective || nodeId),
        status: normalizedProcessStatus(rawStatus),
        rawStatus,
        statusSource: statusValue(node?.status) ? "dag_node" : statusValue(run?.status) ? "agent_run" : statusValue(delegation?.status) ? "agent_delegation" : "",
        dagStatus: statusValue(node?.status),
        agentRunStatus: statusValue(run?.status) || statusValue(delegation?.status),
        childSessionId: String(delegation?.child_session_id || run?.child_session_id || ""),
        summary: String(delegation?.latest_summary || run?.summary || ""),
      }));
    }
  }

  for (const delegation of delegations) {
    if (seenDelegations.has(delegation)) continue;
    const dagId = String(delegation?.dag_id || "");
    const nodeId = String(delegation?.node_id || "");
    const agentRunId = String(delegation?.agent_run_id || delegation?.run_id || "");
    if (agentRunId) seenRuns.add(agentRunId);
    const rawStatus = statusValue(delegation?.status);
    projected.push(Object.freeze({
      id: processIdentity({ dagId, nodeId, agentRunId }), dagId, nodeId, agentRunId,
      title: String(delegation?.agent_name || delegation?.objective || nodeId || agentRunId || "Agent run"),
      status: normalizedProcessStatus(rawStatus), rawStatus, statusSource: rawStatus ? "agent_delegation" : "",
      dagStatus: "", agentRunStatus: rawStatus,
      childSessionId: String(delegation?.child_session_id || ""), summary: String(delegation?.latest_summary || ""),
    }));
  }

  for (const run of agentRuns) {
    const agentRunId = String(run?.agent_run_id || run?.run_id || "");
    if (!agentRunId || seenRuns.has(agentRunId)) continue;
    const rawStatus = statusValue(run?.status);
    projected.push(Object.freeze({
      id: processIdentity({ agentRunId }), dagId: "", nodeId: String(run?.node_id || ""), agentRunId,
      title: String(run?.name || run?.agent_name || run?.objective || agentRunId),
      status: normalizedProcessStatus(rawStatus), rawStatus, statusSource: rawStatus ? "agent_run" : "",
      dagStatus: "", agentRunStatus: rawStatus,
      childSessionId: String(run?.child_session_id || ""), summary: String(run?.summary || run?.latest_summary || ""),
    }));
  }
  return Object.freeze(projected);
}

function copySession(session) {
  return Object.freeze({
    sessionId: session.id,
    activeViewId: session.route.viewId,
    workspaceViewId: session.route.workspaceViewId,
    viewState: Object.freeze(Object.fromEntries([...session.viewState.entries()].map(([id, value]) => [id, { ...value }]))),
  });
}

function resourceDisposer(value) {
  return typeof value?.dispose === "function" ? () => value.dispose() : null;
}

/**
 * Holds UI-only state and view instances for task sessions.  It has no API for
 * commands, terminal execution, or Git mutation.  Dispose the model before
 * disposing its registry so session resources are released first.
 */
export function createTaskWorkbenchModel({ registry = taskWorkbenchRegistry, initialSessionId = "", initialRoute = "" } = {}) {
  if (!registry || typeof registry.resolveRoute !== "function" || typeof registry.load !== "function") {
    throw new TypeError("Task workbench model requires a task workbench registry.");
  }
  const sessions = new Map();
  const listeners = new Set();
  let activeSessionId = "";
  let disposed = false;

  const assertActive = () => {
    if (disposed) throw new Error("Task workbench model is disposed.");
  };
  const isKnownRoute = (route) => {
    const raw = typeof route === "string" ? { viewId: route } : route || {};
    const requested = String(raw.viewId || raw.id || "").trim().toLowerCase();
    const slashIndex = requested.indexOf("/");
    const root = slashIndex >= 0 ? requested.slice(0, slashIndex) : requested;
    const child = slashIndex >= 0 ? requested.slice(slashIndex + 1) : String(raw.workspaceViewId || "").trim().toLowerCase();
    if (!registry.get(root)) return false;
    return root !== "workspace" || !child || Boolean(registry.getWorkspaceView(child));
  };
  const notify = () => {
    const snapshot = api.snapshot();
    for (const listener of listeners) listener(snapshot);
  };
  const ensureSession = (id) => {
    const key = sessionKey(id);
    if (!key) return null;
    if (!sessions.has(key)) {
      sessions.set(key, { id: key, route: registry.resolveRoute(initialRoute), viewState: new Map(), resources: new Map(), loading: new Map(), released: false });
    }
    return sessions.get(key);
  };
  const disposeResource = async (resource, errors) => {
    if (!resource?.dispose) return;
    try { await resource.dispose(); } catch (error) { errors.push(error); }
  };
  const disposeSessionInternal = async (id) => {
    const session = sessions.get(id);
    if (!session) return { errors: [] };
    sessions.delete(id);
    session.released = true;
    const errors = [];
    await Promise.all([...session.resources.values()].map((resource) => disposeResource(resource, errors)));
    session.resources.clear();
    // A pending creation checks released and disposes its newly-created value.
    return { errors };
  };

  const api = {
    snapshot() {
      return Object.freeze({ activeSessionId, sessions: Object.freeze([...sessions.values()].map(copySession)) });
    },
    subscribe(listener) {
      assertActive();
      if (typeof listener !== "function") throw new TypeError("Task workbench listener must be a function.");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setActiveSession(id) {
      assertActive();
      const session = ensureSession(id);
      if (!session) return false;
      const changed = activeSessionId !== session.id;
      activeSessionId = session.id;
      if (changed) notify();
      return changed;
    },
    getSession(id = activeSessionId) {
      const session = sessions.get(sessionKey(id));
      return session ? copySession(session) : null;
    },
    selectView(id, route) {
      assertActive();
      if (!isKnownRoute(route)) return false;
      const session = ensureSession(id);
      if (!session) return false;
      const next = registry.resolveRoute(route);
      const changed = session.route.viewId !== next.viewId || session.route.workspaceViewId !== next.workspaceViewId;
      session.route = next;
      if (!activeSessionId) activeSessionId = session.id;
      if (changed) notify();
      return changed;
    },
    selectWorkspaceView(id, workspaceViewId) {
      assertActive();
      if (!registry.getWorkspaceView(workspaceViewId)) return false;
      const session = ensureSession(id);
      if (!session) return false;
      const next = registry.resolveRoute({ viewId: "workspace", workspaceViewId });
      const changed = session.route.viewId !== next.viewId || session.route.workspaceViewId !== next.workspaceViewId;
      session.route = next;
      if (!activeSessionId) activeSessionId = session.id;
      if (changed) notify();
      return changed;
    },
    patchViewState(id, viewId, patch) {
      assertActive();
      if (!isKnownRoute(viewId)) return false;
      const session = ensureSession(id);
      const descriptor = registry.descriptorForRoute(viewId);
      if (!session || !descriptor || !patch || typeof patch !== "object" || Array.isArray(patch)) return false;
      const stateId = descriptor.parentId ? `workspace/${descriptor.id}` : descriptor.id;
      session.viewState.set(stateId, { ...(session.viewState.get(stateId) || {}), ...patch });
      notify();
      return true;
    },
    async openView(id, route) {
      assertActive();
      if (!isKnownRoute(route)) return null;
      const session = ensureSession(id);
      if (!session) return null;
      if (!api.selectView(id, route)) {
        const current = session?.route;
        if (!registry.descriptorForRoute(current)) return null;
      }
      const selectedRoute = Object.freeze({ ...session.route });
      const descriptor = registry.descriptorForRoute(selectedRoute);
      const resourceId = descriptor.parentId ? `workspace/${descriptor.id}` : descriptor.id;
      const existing = session.resources.get(resourceId);
      if (existing) return Object.freeze({ route: selectedRoute, descriptor, instance: existing.instance });
      if (session.loading.has(resourceId)) return session.loading.get(resourceId);
      const pending = (async () => {
        const definition = await registry.load(descriptor);
        const state = { ...(session.viewState.get(resourceId) || {}) };
        const instance = typeof definition?.create === "function"
          ? await definition.create({ sessionId: session.id, route: selectedRoute, viewId: descriptor.id, state })
          : definition;
        if (session.released || disposed || sessions.get(session.id) !== session) {
          const dispose = resourceDisposer(instance);
          if (dispose) await dispose();
          throw new Error(`Task workbench session \"${session.id}\" was disposed while its view loaded.`);
        }
        const resource = { instance, dispose: typeof definition?.create === "function" ? resourceDisposer(instance) : null };
        session.resources.set(resourceId, resource);
        return Object.freeze({ route: selectedRoute, descriptor, instance });
      })();
      session.loading.set(resourceId, pending);
      try { return await pending; } finally { session.loading.delete(resourceId); }
    },
    async disposeSession(id) {
      assertActive();
      const key = sessionKey(id);
      const result = await disposeSessionInternal(key);
      if (activeSessionId === key) activeSessionId = "";
      notify();
      return result;
    },
    async dispose() {
      if (disposed) return { errors: [] };
      disposed = true;
      const results = await Promise.all([...sessions.keys()].map(disposeSessionInternal));
      activeSessionId = "";
      listeners.clear();
      return { errors: results.flatMap((result) => result.errors) };
    },
  };

  if (sessionKey(initialSessionId)) api.setActiveSession(initialSessionId);
  return Object.freeze(api);
}
