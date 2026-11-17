import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";

const functions = indexAppFunctions(readAppSource());
test("background refresh preserves plan or live graph focus, scroll and open revisions", () => {
  const previous = { scrollLeft: 123, scrollTop: 45 };
  const next = { focus: options => { next.focusOptions = options; } };
  const center = { scrollTop: 67 };
  const revisions = { open: false };
  let rendered = false;
  const refresh = vm.runInNewContext(`${functions.get("refreshWorkflowPreviewSurface").source}; refreshWorkflowPreviewSurface`, {
    render: () => { rendered = true; },
    document: { activeElement: previous, querySelector: selector => selector.includes("graph-surface")
      ? rendered ? next : previous
      : selector === ".desktop-center" ? center : rendered ? revisions : { open: true } },
  });
  refresh();
  assert.equal(next.scrollLeft, 123);
  assert.equal(next.scrollTop, 45);
  assert.equal(center.scrollTop, 67);
  assert.equal(next.focusOptions.preventScroll, true);
  assert.equal(revisions.open, true);
});

test("polling preserves expanded transition evidence only for the same recorded rework", () => {
  for (const nextKey of ["review:1", "review:2"]) {
    const previous = { open: true, dataset: { workflowTransitionKey: "review:1" } };
    const next = { open: false, dataset: { workflowTransitionKey: nextKey } };
    let rendered = false;
    const refresh = vm.runInNewContext(`${functions.get("refreshWorkflowPreviewSurface").source}; refreshWorkflowPreviewSurface`, {
      render: () => { rendered = true; },
      document: { activeElement: null, querySelector: selector => selector === ".workflow-progress-transition" ? rendered ? next : previous : null },
    });
    refresh();
    assert.equal(next.open, nextKey === "review:1");
  }
});

test("polling keeps the animation phase for each running node and edge", () => {
  const animation = (name, time, dataset) => ({ animationName: name, currentTime: time, effect: { target: { closest: () => ({ dataset }) } } });
  const previous = [animation("workflow-node-breathe", 1530, { nodeId: "worker" }), animation("workflow-dot-breathe", 810, { nodeId: "worker" }), animation("workflow-edge-flow", 990, { workflowEdgeFrom: "plan", workflowEdgeTo: "worker" })];
  const next = [...previous.map(item => ({ ...item, currentTime: 0 })), animation("workflow-node-breathe", 0, { nodeId: "new-worker" })];
  let rendered = false;
  const refresh = vm.runInNewContext(`${functions.get("refreshWorkflowPreviewSurface").source}; refreshWorkflowPreviewSurface`, {
    render: () => { rendered = true; },
    document: { activeElement: null, querySelector: selector => selector.includes("graph-surface") ? { getAnimations: () => rendered ? next : previous } : null },
  });
  refresh();
  assert.deepEqual(next.map(item => item.currentTime), [1530, 810, 990, 0]);
});

function harness(selection, request) {
  const state = { activeNav: "templates", workflowPreview: selection };
  const timers = new Map();
  let renders = 0;
  const names = ["stopWorkflowPreviewPolling", "scheduleWorkflowPreviewPolling", "loadWorkflowPreview"];
  const fns = vm.runInNewContext(`${names.map(name => functions.get(name).source).join("\n")}\n({${names.join(",")}})`, {
    state, request, loadSessionWorkflowHistory: async () => {}, render: () => { renders++; }, refreshWorkflowPreviewSurface: () => { renders++; }, encodeURIComponent,
    proposalOverridesFromAssignments: () => ({}), window: {
      setTimeout: (callback, delay) => { const id = timers.size + 1; timers.set(id, { callback, delay }); return id; },
      clearTimeout: id => timers.delete(id),
    },
  });
  return { state, timers, fns, renders: () => renders };
}

test("preview loads only its compiled DAG, not an earlier run from the same task", async () => {
  const calls = [];
  const selection = { sessionId: "session", proposalId: "plan", proposal: null };
  const h = harness(selection, async path => {
    calls.push(path);
    return path.includes("dag-proposals") ? { proposal: { proposal_id: "plan", compiled_agent_dag_id: "new-dag", status: "confirmed" } } :
      { dag: { dag_id: "new-dag", session_id: "session", status: "running", nodes: [] } };
  });
  await h.fns.loadWorkflowPreview();
  assert.deepEqual(calls, ["/api/sessions/session/dag-proposals/plan", "/api/agent-dags/new-dag"]);
  assert.equal(selection.runtime.dag.dag_id, "new-dag");
  assert.equal([...h.timers.values()][0].delay, 1000);
});

test("unstarted plans show no invented execution and can discover later confirmation", async () => {
  let calls = 0;
  const selection = { sessionId: "session", proposalId: "plan" };
  const h = harness(selection, async () => { calls++; return { proposal: { proposal_id: "plan", status: "review_ready", compiled_agent_dag_id: null } }; });
  await h.fns.loadWorkflowPreview();
  assert.equal(calls, 1);
  assert.equal(selection.runtime, undefined);
  assert.equal([...h.timers.values()][0].delay, 3000);
});

test("cross-session runtime and stale responses cannot replace the chosen workflow", async () => {
  const selection = { sessionId: "session", dagId: "dag" };
  const h = harness(selection, async () => ({ dag: { dag_id: "dag", session_id: "other" } }));
  await h.fns.loadWorkflowPreview();
  assert.match(selection.error, /does not belong/);
  assert.equal(selection.runtime, undefined);
  let resolve;
  const pending = harness(selection, () => new Promise(done => { resolve = done; }));
  const loading = pending.fns.loadWorkflowPreview();
  pending.state.workflowPreview = null;
  resolve({ dag: { dag_id: "dag", session_id: "session" } });
  await loading;
  assert.equal(selection.runtime, undefined);
  assert.equal(pending.timers.size, 0);
});

test("background network errors keep last progress and are visible and retryable", async () => {
  const runtime = { dag: { dag_id: "dag", status: "running", nodes: [] } };
  const selection = { sessionId: "session", dagId: "dag", runtime };
  const h = harness(selection, async () => { throw Error("Disconnected"); });
  await h.fns.loadWorkflowPreview({ background: true });
  assert.equal(selection.runtime, runtime);
  assert.equal(selection.error, "Disconnected");
  assert.equal(selection.loading, false);
  assert.equal(h.timers.size, 1);
});

test("leaving the panel cancels polling and terminal workflows stop refreshing", () => {
  const selection = { sessionId: "session", dagId: "dag", runtime: { dag: { status: "waiting_human" } } };
  const h = harness(selection, async () => ({}));
  h.fns.scheduleWorkflowPreviewPolling(selection);
  const timer = [...h.timers.values()][0];
  assert.equal(h.timers.size, 1);
  h.state.activeNav = "orchestrator";
  h.fns.stopWorkflowPreviewPolling();
  assert.equal(h.timers.size, 0);
  timer.callback();
  assert.equal(h.renders(), 0);
  h.state.activeNav = "templates";
  selection.runtime.dag.status = "completed";
  h.fns.scheduleWorkflowPreviewPolling(selection);
  assert.equal(h.timers.size, 0);
});

test("embedded workflow tabs poll only while their own conversation is selected", async () => {
  const selection = { embedded: true, sessionId: "session", dagId: "dag", runtime: { dag: { status: "running" } } };
  const h = harness(selection, async () => ({ dag: { dag_id: "dag", session_id: "session", status: "running" } }));
  h.state.activeNav = "orchestrator";
  h.state.selectedSessionId = "session";
  h.fns.scheduleWorkflowPreviewPolling(selection);
  assert.equal([...h.timers.values()][0].delay, 1000);
  await h.fns.loadWorkflowPreview({ background: true });
  assert.equal(selection.runtime.dag.dag_id, "dag");
  h.fns.stopWorkflowPreviewPolling();
  h.state.selectedSessionId = "other";
  h.fns.scheduleWorkflowPreviewPolling(selection);
  assert.equal(h.timers.size, 0);
});

test("startup hydrates the selected conversation workflow even outside mission workspace navigation", async () => {
  const state = { activeNav: "orchestrator", workflowPreview: { embedded: true, sessionId: "session", dagId: "weather" }, workspaceDetail: null };
  const calls = [];
  const restore = vm.runInNewContext(`${functions.get("restoreWorkspaceSessionFromLocation").source}; restoreWorkspaceSessionFromLocation`, {
    state, getLocationSessionId: () => "session", getLocationRunId: () => "", isWorkspaceSurfaceNav: () => false,
    getWorkspaceSessionId: detail => detail?.session?.session_id, getWorkspaceSelectedRunId: () => "",
    loadSessionWorkspace: async sessionId => { calls.push("session"); state.workspaceDetail = { session: { session_id: sessionId } }; },
    loadWorkflowPreview: async () => { calls.push("workflow"); }, render: () => {},
  });
  await restore();
  assert.deepEqual(calls, ["session", "workflow"]);
  calls.length = 0;
  await restore();
  assert.deepEqual(calls, ["workflow"]);
  state.workflowPreview = null;
  calls.length = 0;
  await restore();
  assert.deepEqual(calls, []);
});

test("reviewing a completed run still refreshes another ongoing run in the same conversation", () => {
  const selection = { sessionId: "session", dagId: "old", runtime: { dag: { status: "completed" } },
    history: { items: [{ workflow_run_id: "active", status: "running" }] } };
  const h = harness(selection, async () => ({}));
  h.fns.scheduleWorkflowPreviewPolling(selection);
  assert.equal(h.timers.size, 1);
  selection.history.items[0].status = "completed";
  h.fns.scheduleWorkflowPreviewPolling(selection);
  assert.equal(h.timers.size, 0);
});
