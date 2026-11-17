const loads = new WeakMap();

export async function setMemoryManagementPanel({ state, render, confirm }, panel, memoryId = "") {
  const memory = state.memory;
  const workspace = state.security.workspaceId || "default";
  const current = () => state.memory === memory && (state.security.workspaceId || "default") === workspace;
  if (memory.saving || !["", "record", "settings"].includes(panel)) return false;
  const selected = panel === "record" ? memory.records.find(item => item.memory_id === memoryId) : null;
  if (panel === "record" && !selected) return false;
  const editing = memory.records.find(item => item.memory_id === memory.editingId) || memory.selectedRecord;
  if (memory.editingId && memory.editContent.trim() !== (editing?.content || "").trim()) {
    const discard = await confirm({ type: "warning", title: "Discard unsaved Memory changes?",
      message: "Your changes have not been saved.", confirmLabel: "Discard changes", destructive: true });
    if (!discard || !current()) return false;
  }
  if (!current()) return false;
  memory.panel = panel; memory.selectedRecord = selected;
  memory.editingId = ""; memory.editContent = ""; memory.editVersion = null; memory.purgeConfirmId = "";
  state.error = null;
  render();
  return true;
}

/** Core records paint first; diagnostic panels cannot hold search/edit open. */
export async function refreshMemoryWorkspace({ state, request, render }, shouldRender = true) {
  const memory = state.memory, workspace = state.security.workspaceId || "default";
  const generation = (loads.get(memory) || 0) + 1;
  loads.set(memory, generation);
  const current = () => state.memory === memory && (state.security.workspaceId || "default") === workspace && loads.get(memory) === generation;
  const settingsAtStart = memory.settings;
  state.memoryLoading = true;
  memory.partialError = "";
  memory.coreUnavailable = false;
  if (shouldRender) render();
  const params = new URLSearchParams({ status: memory.statusFilter || "active", limit: "100" });
  if (memory.scopeFilter && memory.scopeFilter !== "all") params.set("scope_kind", memory.scopeFilter);
  if (memory.kindFilter && memory.kindFilter !== "all") params.set("kind", memory.kindFilter);
  if (memory.query?.trim()) params.set("query", memory.query.trim());
  const pageFilterKey = `${workspace}:${params}`;
  if (memory.pageFilterKey !== pageFilterKey) memory.pageOffset = 0;
  memory.pageFilterKey = pageFilterKey;
  params.set("offset", String(memory.pageOffset || 0));
  const core = await Promise.allSettled([request(`/api/memories?${params}`), request("/api/memory-settings"), request("/api/memory-candidates?status=pending")]);
  if (!current()) return;
  if (core[0].status === "fulfilled") {
    const page = core[0].value || {};
    memory.records = page.items || [];
    memory.total = Number.isSafeInteger(page.total) ? page.total : memory.records.length;
    memory.pageOffset = page.offset || 0;
    memory.pageLimit = page.limit || 100;
    memory.hasMore = page.has_more === true;
    memory.nextOffset = page.next_offset ?? null;
  }
  memory.coreUnavailable = core[0].status === "rejected";
  if (memory.settings === settingsAtStart && !memory.saving) {
    if (core[1].status === "fulfilled") memory.settings = core[1].value;
    memory.settingsError = core[1].status === "rejected" ? "Could not load Memory settings." : "";
  }
  if (memory.settings?.enabled === false) memory.recommendations = null;
  if (core[2].status === "fulfilled") memory.candidates = core[2].value?.items || [];
  const failures = core.filter(result => result.status === "rejected").length;
  if (failures) memory.partialError = memory.coreUnavailable ? "Core Memory data could not refresh. Retry before treating this view as current." : "Some Memory panels could not refresh; showing the last saved data.";
  state.memoryLoading = false;
  if (shouldRender) render();

  const sessionId = state.selectedSessionId || state.workspaceDetail?.session?.session_id || "";
  const sessionPath = sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}` : "";
  const panels = [
    ["/api/memory-retrieval/status", data => { memory.retrievalStatus = data; }],
    ["/api/memory-knowledge/status", data => { memory.knowledgeStatus = data; }],
    ["/api/memory-observability", data => { memory.observability = data; }],
    ["/api/memory-maintenance", data => { memory.maintenance = data?.last_run || memory.maintenance; }],
    ["/api/memory-intelligence/evaluation", data => { memory.intelligenceEvaluation = data; }],
    ["/api/memory-onboarding", data => { memory.onboarding = data; }],
    ["/api/memory-effectiveness", data => { memory.effectiveness = data; }],
    ["/api/memory-operations", data => { memory.operations = data; }],
    ["/api/memory-collections", data => { memory.collections = data?.items || []; }],
    ["/api/memory-shares", data => { memory.shares = data?.items || []; memory.sharedViews = data?.views || []; }],
    ["/api/memory-conflicts?status=pending", data => { memory.conflicts = data?.items || []; }],
    ["/api/memory-external-sources", data => { memory.externalSources = data?.items || []; memory.syncRuns = data?.runs || []; }],
    ["/api/memory-tools", data => { memory.mcpConnection = data?.connection || null; }],
  ];
  if (sessionPath) panels.push(
    [`${sessionPath}/memory-recommendations`, data => { memory.recommendations = memory.settings?.enabled === false ? null : data; }],
    [`${sessionPath}/memory-overlay`, data => { memory.overlays = data; }],
    [`${sessionPath}/memory-contexts`, data => { memory.contexts = data; }],
    [`${sessionPath}/memory-reviews`, data => { memory.funnel = data; }],
  );
  // All rejections are observed; optional background work cannot reject the
  // action that already loaded core records. A newer filter wins every race.
  void Promise.allSettled(panels.map(async ([path, apply]) => {
    const data = await request(path);
    if (!current()) return;
    if (path.startsWith("/api/sessions/") && sessionId !== (state.selectedSessionId || state.workspaceDetail?.session?.session_id || "")) return;
    apply(data);
    if (path === "/api/memory-tools" && state.activeNav === "memory" && !memory.editingId && !memory.saving) render();
  })).then(results => {
    if (!current()) return;
    const count = results.filter(result => result.status === "rejected").length;
    if (count && !memory.coreUnavailable) memory.partialError = `${failures + count} Memory panels could not refresh; showing the last saved data.`;
    if (!memory.editingId && (state.activeNav === "memory" || shouldRender && state.activeNav === undefined)) render();
  });
}

export async function saveMemoryRecord({ state, request, render, refresh }, memoryId) {
  const memory = state.memory, workspace = state.security.workspaceId || "default";
  const current = () => state.memory === memory && (state.security.workspaceId || "default") === workspace;
  const content = memory.editContent.trim();
  if (!memoryId || !content || memory.saving) return;
  memory.saving = true; state.error = null; render();
  try {
    const updated = await request(`/api/memories/${encodeURIComponent(memoryId)}`, { method: "PATCH", body: JSON.stringify({ content, expected_version: memory.editVersion }) });
    if (!current()) return;
    if (memory.selectedRecord?.memory_id === memoryId) memory.selectedRecord = { ...memory.selectedRecord, ...updated, content: updated?.content || content };
    memory.editingId = ""; memory.editContent = ""; memory.editVersion = null;
    memory.recommendations = null; memory.searchResult = null;
    await refresh(false);
    if (current()) state.notice = "Memory updated.";
  } catch (error) {
    if (current()) {
      if (error.code === "memory_version_conflict") await refresh(false);
      if (current()) state.error = error.message || "Failed to update memory. Your draft is kept; reload the current record before retrying.";
    }
  } finally { memory.saving = false; if (current()) render(); }
}

export async function changeMemoryRecordStatus({ state, request, render, refresh }, memoryId, mode) {
  const memory = state.memory, workspace = state.security.workspaceId || "default";
  const current = () => state.memory === memory && (state.security.workspaceId || "default") === workspace;
  const record = memory.records.find(item => item.memory_id === memoryId) || (memory.selectedRecord?.memory_id === memoryId ? memory.selectedRecord : null);
  if (!record || !["delete", "restore"].includes(mode) || memory.saving) return;
  memory.saving = true; state.error = null; render();
  try {
    await request(`/api/memories/${encodeURIComponent(memoryId)}${mode === "restore" ? "/restore" : ""}`, {
      method: mode === "restore" ? "POST" : "DELETE", body: JSON.stringify({ expected_version: record.version }),
    });
    if (!current()) return;
    if (memory.selectedRecord?.memory_id === memoryId) { memory.panel = ""; memory.selectedRecord = null; }
    memory.recommendations = null; memory.searchResult = null;
    await refresh(false);
    if (current()) state.notice = mode === "restore" ? "Memory restored." : "Memory deleted. You can restore it from Deleted.";
  } catch (error) { if (current()) state.error = error.message || `Failed to ${mode} memory.`; }
  finally { memory.saving = false; if (current()) render(); }
}
