import assert from "node:assert/strict";
import test from "node:test";
import { renderScheduledTaskControl, renderScheduleRunControl } from "../src/schedule-manager-view.js";
import { cancelScheduleExecution, createScheduleActions, deleteScheduleTrigger } from "../src/schedule-actions.js";

const escape = value => String(value).replaceAll('"', "&quot;");
test("schedule controls distinguish cancellation, abandonment and actual settlement", () => {
  const run = { schedule_id: 'schedule"1', run_id: "run-1", status: "queued" };
  assert.match(renderScheduleRunControl(run, escape), /Cancel task/u);
  assert.match(renderScheduleRunControl(run, escape), /schedule&quot;1/u);
  assert.match(renderScheduleRunControl({ ...run, status: "recovery_required" }, escape), /Abandon task/u);
  assert.match(renderScheduleRunControl({ ...run, cancel_requested_at: "now" }, escape), /Stopping/u);
  assert.doesNotMatch(renderScheduleRunControl({ ...run, cancel_requested_at: "now" }, escape), /button/u);
  for (const status of ["cancelled", "completed", "failed"]) assert.equal(renderScheduleRunControl({ ...run, status }, escape), "");
});

test("cancellation returns its receipt without keeping unrelated controls busy until exit", async () => {
  const requests = [], refreshed = [];
  const state = { schedules: { runs: {}, saving: false }, workspaceDetail: { session: { session_id: "session-1" } } };
  await cancelScheduleExecution({ state,
      render: () => {},
      request: async (path, options) => {
        requests.push(`${options?.method || "GET"} ${path}`);
        return { schedule_id: "schedule-1", run_id: "run-1", session_id: "session-1", cancel_requested_at: "accepted",
          status: options ? "running" : "cancelled", finished_at: options ? null : "stopped" };
      },
      loadSessionWorkspace: async id => refreshed.push(id), loadSchedules: async () => {}, loadInbox: async () => {},
    }, "schedule-1", "run-1");
  assert.deepEqual(requests, ["POST /api/schedules/schedule-1/runs/run-1/cancel"]);
  assert.deepEqual(refreshed, []);
  assert.equal(state.schedules.runs["schedule-1"][0].status, "running");
  assert.match(state.notice, /still stopping/u);
  assert.equal(state.schedules.saving, false);
});

function monitorFixture(handler) {
  let time = 0, nextId = 0, actions;
  const timers = new Map();
  const page = Object.assign(new EventTarget(), { hidden: false });
  const state = { activeNav: "scheduled", security: { workspaceId: "default" }, schedules: { items: [], runs: {}, historyId: "schedule-1", draft: {} }, workspaceDetail: null };
  const requests = [];
  const dependencies = { state, document: page, render: () => actions?.sync(),
    request: async (path, options) => { requests.push({ path, options }); return handler(path, options); },
    loadSessionWorkspace: async () => {}, loadSchedules: async () => {}, loadInbox: async () => {},
    setTimeout: (callback, delay) => { const id = ++nextId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  };
  actions = createScheduleActions(dependencies);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { state, page, actions, requests, timers, flush, dependencies, get time() { return time; },
    async step() {
      const [id, timer] = timers.entries().next().value || [];
      assert.ok(timer, "Expected a scheduled status poll.");
      timers.delete(id); time += timer.delay; timer.callback(); await flush();
    } };
}
const receipt = (finished = false) => ({ schedule_id: "schedule-1", run_id: "run-1", status: finished ? "cancelled" : "running",
  cancel_requested_at: "accepted", finished_at: finished ? "stopped" : null });

test("visible history follows a slow cancellation and keeps watching for future runs", async () => {
  let finished = false;
  const fixture = monitorFixture((_path, options) => options.method ? receipt() : { items: [receipt(finished)] });
  try {
    await fixture.actions.cancel("schedule-1", "run-1");
    assert.equal(fixture.state.schedules.saving, false);
    while (fixture.time <= 31_000) await fixture.step();
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].status, "running");
    finished = true; await fixture.step();
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].status, "cancelled");
    assert.match(fixture.state.notice, /Task cancelled/u);
    assert.equal(fixture.timers.size, 1);
  } finally { fixture.actions.dispose(); }
});

test("hidden pages stop requests and returning to the view fetches the latest status", async () => {
  let finished = false;
  const fixture = monitorFixture(() => ({ items: [receipt(finished)] }));
  try {
    fixture.actions.sync(); await fixture.step();
    fixture.page.hidden = true; fixture.page.dispatchEvent(new Event("visibilitychange"));
    assert.equal(fixture.timers.size, 0);
    assert.equal(fixture.requests[0].options.signal.aborted, true);
    finished = true;
    fixture.page.hidden = false; fixture.page.dispatchEvent(new Event("visibilitychange"));
    await fixture.step();
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].status, "cancelled");
  } finally { fixture.actions.dispose(); }
});

test("a late status response cannot repopulate a different workspace or a closed history", async () => {
  for (const change of ["workspace", "history", "navigation", "preview"]) {
    let resolve;
    const fixture = monitorFixture(() => new Promise(done => { resolve = done; }));
    try {
      fixture.actions.sync(); await fixture.step();
      if (change === "workspace") { fixture.state.security.workspaceId = "other"; fixture.actions.reset(); }
      else if (change === "history") fixture.state.schedules.historyId = "";
      else if (change === "preview") fixture.state.workflowPreview = { embedded: true };
      else fixture.state.activeNav = "inbox";
      fixture.actions.sync();
      assert.equal(fixture.requests[0].options.signal.aborted, true);
      resolve({ items: [receipt(true)] }); await fixture.flush();
      assert.deepEqual(fixture.state.schedules.runs, {});
      assert.equal(fixture.timers.size, 0);
      assert.equal(fixture.requests[0].options.headers["x-my-mate-workspace-id"], "default");
    } finally { fixture.actions.dispose(); }
  }
});

test("temporary status errors retry and clear after recovery", async () => {
  let calls = 0;
  const fixture = monitorFixture(() => { if (++calls === 1) throw new TypeError("offline"); return { items: [receipt(true)] }; });
  try {
    fixture.actions.sync(); await fixture.step();
    assert.equal(fixture.state.schedules.error, "offline");
    await fixture.step();
    assert.equal(fixture.state.schedules.error, null);
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].status, "cancelled");
    assert.equal(fixture.timers.size, 1);
  } finally { fixture.actions.dispose(); }
});

test("the scheduled task page follows its own execution without opening history", async () => {
  let finished = false;
  const fixture = monitorFixture(() => receipt(finished));
  fixture.state.activeNav = "orchestrator";
  fixture.state.selectedSessionId = "session-1";
  fixture.state.workspaceDetail = { session: { session_id: "session-1", status: "running",
    metadata: { schedule_invocation: true, schedule_id: "schedule-1", schedule_run_id: "run-1" } } };
  try {
    fixture.actions.sync(); await fixture.step();
    assert.match(fixture.requests[0].path, /\/runs\/run-1$/u);
    assert.match(renderScheduledTaskControl(fixture.state.workspaceDetail, fixture.state.schedules.runs, escape), /Stopping/u);
    finished = true; await fixture.step();
    assert.equal(renderScheduledTaskControl(fixture.state.workspaceDetail, fixture.state.schedules.runs, escape), "");
    assert.equal(fixture.timers.size, 0);
  } finally { fixture.actions.dispose(); }
});

test("a manual schedule refresh replaces the existing history subscription", async () => {
  let finished = true;
  const fixture = monitorFixture(path => path === "/api/schedules" ? { items: [{ schedule_id: "schedule-1" }] } : { items: [receipt(finished)] });
  try {
    fixture.actions.sync(); await fixture.step();
    assert.equal(fixture.timers.size, 1);
    finished = false;
    await fixture.actions.loadSchedules(false); await fixture.step();
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].status, "running");
    assert.equal(fixture.timers.size, 1);
  } finally { fixture.actions.dispose(); }
});

test("an empty open history discovers a newly triggered run without reopening", async () => {
  let items = [];
  const fixture = monitorFixture(() => ({ items }));
  try {
    fixture.actions.sync(); await fixture.step();
    assert.equal(fixture.timers.size, 1);
    items = [receipt()]; await fixture.step();
    assert.equal(fixture.state.schedules.runs["schedule-1"][0].run_id, "run-1");
  } finally { fixture.actions.dispose(); }
});

test("a late cancellation receipt or schedule list cannot cross workspace boundaries", async () => {
  for (const operation of ["cancel", "list", "delete"]) {
    let resolve;
    const fixture = monitorFixture(() => new Promise(done => { resolve = done; }));
    try {
      const promise = operation === "cancel" ? fixture.actions.cancel("schedule-1", "run-1")
        : operation === "delete" ? deleteScheduleTrigger(fixture.dependencies, "schedule-1") : fixture.actions.loadSchedules();
      fixture.state.security.workspaceId = "other"; fixture.actions.reset();
      resolve(operation === "cancel" ? receipt() : { items: [{ schedule_id: "old-workspace" }] });
      await promise;
      assert.deepEqual(fixture.state.schedules.runs, {});
      assert.deepEqual(fixture.state.schedules.items, []);
      assert.equal(fixture.state.schedules.saving, false);
    } finally { fixture.actions.dispose(); }
  }
});

test("task controls survive trigger deletion and close when the checkpoint settles", () => {
  const session = { status: "failed", metadata: { schedule_invocation: true, schedule_id: "deleted-trigger", schedule_run_id: "run-1" } };
  assert.match(renderScheduledTaskControl({ session, task_checkpoint: { status: "resumable" } }, {}, escape), /Abandon task/u);
  const stopping = { "deleted-trigger": [{ run_id: "run-1", status: "running", cancel_requested_at: "accepted" }] };
  assert.equal(renderScheduledTaskControl({ session, task_checkpoint: { status: "superseded" } }, stopping, escape), "");
  assert.equal(renderScheduledTaskControl({ session: { status: "running" } }, {}, escape), "");
});
