import { createAsyncResourceState } from "./async-resource-model.js";

export async function cancelScheduleExecution({ state, request, render, loadSessionWorkspace, loadSchedules, loadInbox }, scheduleId, runId) {
  if (!scheduleId || !runId) return;
  const schedules = state.schedules, workspaceId = state.security?.workspaceId || "default";
  const current = () => state.schedules === schedules && (state.security?.workspaceId || "default") === workspaceId;
  state.schedules.saving = true;
  state.schedules.error = null;
  render();
  try {
    const path = `/api/schedules/${encodeURIComponent(scheduleId)}/runs/${encodeURIComponent(runId)}`;
    const run = await request(`${path}/cancel`, { method: "POST", body: JSON.stringify({}), headers: { "x-my-mate-workspace-id": workspaceId } });
    if (!current()) return;
    rememberScheduleRun(state, run);
    state.notice = run.status === "cancelled" ? "Task cancelled. Saved progress is retained." : run.finished_at ? "Task already finished." : "Cancellation saved. The task is still stopping.";
    const sessionId = state.workspaceDetail?.session?.session_id;
    if (run.finished_at) {
      if (sessionId && sessionId === run.session_id) await loadSessionWorkspace(sessionId, false);
      if (current()) await Promise.all([loadSchedules(false), loadInbox(false)]);
    }
  } catch (error) {
    if (current()) state.schedules.error = error.message || "Task cancellation could not be confirmed.";
  } finally { schedules.saving = false; if (current()) render(); }
}

function rememberScheduleRun(state, run) {
  const runs = state.schedules.runs[run.schedule_id] || [];
  state.schedules.runs[run.schedule_id] = [run, ...runs.filter(item => item.run_id !== run.run_id)];
}

/** One visible schedule history or task owns one cancellable status subscription. */
export function createScheduleActions(dependencies) {
  const { state, request, render, loadSessionWorkspace, loadInbox,
    document: page = globalThis.document, window: surface = globalThis.window,
    setTimeout: later = globalThis.setTimeout, clearTimeout: clear = globalThis.clearTimeout } = dependencies;
  let watching = null, timer = null, disposed = false;
  const initialDraft = { ...state.schedules.draft };
  const terminal = run => !!run.finished_at || ["completed", "failed", "cancelled"].includes(run.status);
  const workspace = () => state.security?.workspaceId || "default";
  function target() {
    if (disposed || page?.hidden || state.workflowPreview?.embedded) return null;
    if (state.activeNav === "scheduled" && state.schedules.historyId) return { scheduleId: state.schedules.historyId };
    const session = state.workspaceDetail?.session;
    if (state.activeNav === "orchestrator" && session?.metadata?.schedule_invocation &&
      (!state.selectedSessionId || state.selectedSessionId === session.session_id) &&
      session.metadata.schedule_id && session.metadata.schedule_run_id) {
      return { scheduleId: session.metadata.schedule_id, runId: session.metadata.schedule_run_id, sessionId: session.session_id };
    }
    return null;
  }
  const key = value => JSON.stringify([workspace(), value]);
  const current = watch => watching === watch && state.schedules === watch.schedules && !!target() && key(target()) === watch.key;
  function stop() {
    if (timer !== null) clear(timer);
    timer = null;
    watching?.abort.abort(); watching = null;
  }
  function schedule(watch, delay) {
    if (!current(watch)) return;
    timer = later(() => { timer = null; void poll(watch); }, delay);
    timer?.unref?.();
  }
  async function poll(watch) {
    if (!current(watch)) { if (watching === watch) stop(); return; }
    try {
      const base = `/api/schedules/${encodeURIComponent(watch.scheduleId)}/runs`;
      const response = await request(watch.runId ? `${base}/${encodeURIComponent(watch.runId)}` : `${base}?limit=20`, {
        signal: watch.abort.signal, headers: { "x-my-mate-workspace-id": watch.workspaceId },
      });
      if (!current(watch)) return;
      const restored = watch.error && state.schedules.error === watch.error;
      if (restored) state.schedules.error = null;
      watch.error = null;
      const runs = watch.runId ? [response] : response.items || [];
      const previous = state.schedules.runs[watch.scheduleId] || [];
      const changed = JSON.stringify(watch.runId ? previous.find(run => run.run_id === watch.runId) : previous) !== JSON.stringify(watch.runId ? response : runs);
      if (watch.runId) rememberScheduleRun(state, response);
      else state.schedules.runs[watch.scheduleId] = runs;
      if (runs.some(run => run.status === "cancelled" && previous.some(old => old.run_id === run.run_id && old.cancel_requested_at && !terminal(old)))) {
        state.notice = "Task cancelled. Saved progress is retained.";
      }
      if (changed || restored) render();
      if (watch.runId && runs.every(terminal)) {
        if (watch.sessionId && state.workspaceDetail?.session?.session_id === watch.sessionId) await loadSessionWorkspace(watch.sessionId, false);
        if (current(watch)) { await loadInbox(false); if (current(watch)) render(); }
        return;
      }
      watch.delay = runs.every(terminal) ? 5000 : changed ? 1000 : Math.min(5000, watch.delay * 2);
    } catch (error) {
      if (!current(watch) || watch.abort.signal.aborted) return;
      watch.error = error.message || "Task status could not be refreshed.";
      state.schedules.error = watch.error;
      render();
      if ([400, 401, 403, 404].includes(error.status)) return;
      watch.delay = Math.min(10000, watch.delay * 2);
    }
    schedule(watch, watch.delay);
  }
  function sync(force = false) {
    const selected = target();
    if (!selected) { stop(); return; }
    if (!force && watching?.key === key(selected) && watching.schedules === state.schedules) return;
    stop();
    const watch = { ...selected, key: key(selected), workspaceId: workspace(), schedules: state.schedules, abort: new AbortController(), delay: 1000 };
    watching = watch; schedule(watch, 0);
  }
  async function loadHistory(scheduleId) {
    state.schedules.historyId = state.schedules.historyId === scheduleId ? "" : scheduleId;
    sync(true); render();
  }
  async function loadSchedules(shouldRender = true) {
    const schedules = state.schedules, workspaceId = workspace();
    const valid = () => state.schedules === schedules && workspace() === workspaceId;
    schedules.loading = true; schedules.error = null;
    dependencies.startResourceLoad?.("schedules", schedules.items.length);
    if (shouldRender) render();
    try {
      const response = await request("/api/schedules", { headers: { "x-my-mate-workspace-id": workspaceId } });
      if (!valid()) return;
      schedules.items = response.items || [];
      dependencies.completeResourceLoad?.("schedules", schedules.items.length);
    } catch (error) {
      if (!valid()) return;
      schedules.error = error.message || "Schedules could not be loaded.";
      dependencies.failResourceLoad?.("schedules", error, schedules.items.length);
    } finally {
      schedules.loading = false;
      if (valid()) { sync(true); if (shouldRender) render(); }
    }
  }
  const visibility = () => sync();
  page?.addEventListener("visibilitychange", visibility);
  surface?.addEventListener("pagehide", stop);
  surface?.addEventListener("pageshow", visibility);
  return {
    sync, loadHistory, loadSchedules,
    reset() {
      stop();
      state.schedules = { items: [], runs: {}, loading: false, saving: false, editorOpen: false, editingId: "", historyId: "", deleteConfirmId: "", error: null, draft: { ...initialDraft } };
      if (state.resources) state.resources.schedules = createAsyncResourceState();
    },
    async cancel(scheduleId, runId) { await cancelScheduleExecution(dependencies, scheduleId, runId); sync(true); },
    dispose() {
      disposed = true; stop();
      page?.removeEventListener("visibilitychange", visibility);
      surface?.removeEventListener("pagehide", stop);
      surface?.removeEventListener("pageshow", visibility);
    },
  };
}

export async function deleteScheduleTrigger({ state, request, render, loadSchedules }, scheduleId) {
  const schedules = state.schedules, workspaceId = state.security?.workspaceId || "default";
  const current = () => state.schedules === schedules && (state.security?.workspaceId || "default") === workspaceId;
  state.schedules.saving = true;
  render();
  try {
    await request(`/api/schedules/${encodeURIComponent(scheduleId)}`, { method: "DELETE", headers: { "x-my-mate-workspace-id": workspaceId } });
    if (!current()) return;
    state.schedules.deleteConfirmId = "";
    if (state.schedules.historyId === scheduleId) state.schedules.historyId = "";
    await loadSchedules(false);
    if (current()) state.notice = "Trigger deleted. Accepted tasks continue; open a task to cancel it.";
  } catch (error) {
    if (current()) state.schedules.error = error.message || "Schedule could not be deleted.";
  } finally {
    schedules.saving = false;
    if (current()) render();
  }
}
