export async function refreshMemorySettings({ state, request, render }, shouldRender = true) {
  const workspaceId = state.security.workspaceId || "default";
  const memoryState = state.memory;
  const settingsAtStart = memoryState.settings;
  if (memoryState.saving) return;
  state.memory.settingsLoading = true;
  state.memory.settingsError = "";
  if (shouldRender) render();
  try {
    const settings = await request("/api/memory-settings");
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId && state.memory.settings === settingsAtStart && !state.memory.saving) {
      state.memory.settings = settings;
      if (!settings.enabled) state.memory.recommendations = null;
    }
  } catch (error) {
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId && state.memory.settings === settingsAtStart && !state.memory.saving) state.memory.settingsError = error.message || "Could not load Memory settings.";
  } finally {
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) {
      state.memory.settingsLoading = false;
      if (shouldRender) render();
    }
  }
}

export async function updateMemoryEnabled({ state, request, render }, enabled) {
  const workspaceId = state.security.workspaceId || "default";
  const memoryState = state.memory;
  if (!state.memory.settings || state.memory.settings.workspace_id !== workspaceId || state.memory.saving || state.security.identity && !state.security.identity.permissions?.includes("memory.write")) return;
  state.memory.saving = true;
  state.memory.settingsError = "";
  render();
  try {
    const settings = await request("/api/memory-settings", { method: "PUT", body: JSON.stringify({ enabled }) });
    if (state.memory !== memoryState || (state.security.workspaceId || "default") !== workspaceId) return;
    state.memory.settings = settings;
    if (!settings.enabled) state.memory.recommendations = null;
    state.notice = settings.enabled ? "Memory is on for this Workspace." : "Memory is off. Saved memories are kept.";
  } catch (error) {
    if (state.memory !== memoryState || (state.security.workspaceId || "default") !== workspaceId) return;
    try {
      const settings = await request("/api/memory-settings");
      if (state.memory !== memoryState || (state.security.workspaceId || "default") !== workspaceId) return;
      state.memory.settings = settings;
      if (!settings.enabled) state.memory.recommendations = null;
    } catch {}
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) state.memory.settingsError = error.message || "Could not change Memory settings.";
  } finally {
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) {
      state.memory.saving = false;
      render();
    }
  }
}

export async function saveMemoryPreferences({ state, request, render, loadMemoryStatus }) {
  const workspaceId = state.security.workspaceId || "default";
  const memoryState = state.memory;
  if (!memoryState.settings || memoryState.settings.workspace_id !== workspaceId || memoryState.saving || state.security.identity && !state.security.identity.permissions?.includes("memory.write")) return;
  const draft = memoryState.settingsDraft;
  const settings = { ...(draft || memoryState.settings) };
  delete settings.enabled;
  memoryState.saving = true;
  state.error = null;
  render();
  try {
    const saved = await request("/api/memory-settings", { method: "PUT", body: JSON.stringify(settings) });
    if (state.memory !== memoryState || (state.security.workspaceId || "default") !== workspaceId) return;
    memoryState.settings = saved;
    if (memoryState.settingsDraft === draft) memoryState.settingsDraft = null;
    await loadMemoryStatus(false);
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) state.notice = "Memory settings saved.";
  } catch (error) {
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) state.error = error.message || "Failed to save memory settings.";
  } finally {
    if (state.memory === memoryState && (state.security.workspaceId || "default") === workspaceId) {
      memoryState.saving = false;
      render();
    }
  }
}

export function installMemorySettingsSync({ state, request, render, window, document }) {
  let pending = false;
  const refresh = () => {
    if (pending || document.visibilityState === "hidden" || !state.security.identity?.permissions?.includes("memory.read")) return;
    pending = true;
    const memoryState = state.memory;
    const enabled = memoryState.settings?.enabled;
    const error = memoryState.settingsError;
    void refreshMemorySettings({ state, request, render }, false).finally(() => {
      pending = false;
      if (state.memory === memoryState && (memoryState.settings?.enabled !== enabled || memoryState.settingsError !== error)) render();
    });
  };
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

export function captureMemoryView(document) {
  const openSections = [...document.querySelectorAll(".memory-page-surface > details")].map(section => section.open);
  const focused = document.activeElement;
  const panel = document.querySelector(".memory-management-panel");
  const panelKey = panel?.dataset.memoryPanelKey;
  const scrollTop = panel?.querySelector(".memory-panel-body")?.scrollTop || 0;
  const field = focused?.dataset?.field?.startsWith("memory.") ? focused.dataset.field : null;
  const action = panel?.contains(focused) ? focused?.dataset?.action : focused?.dataset?.action === "set-memory-enabled" ? focused.dataset.action : null;
  const selection = field && typeof focused.selectionStart === "number" ? [focused.selectionStart, focused.selectionEnd] : null;
  return () => {
    document.querySelectorAll(".memory-page-surface > details").forEach((section, index) => { section.open = openSections[index] || false; });
    const nextPanel = document.querySelector(".memory-management-panel");
    document.body.classList.toggle("memory-panel-open", Boolean(nextPanel));
    if (document.querySelector(".studio-dialog, .command-palette")) return;
    if (nextPanel && nextPanel.dataset.memoryPanelKey !== panelKey) {
      nextPanel.querySelector('[data-action="close-memory-panel"]')?.focus({ preventScroll: true }); return;
    }
    if (nextPanel) nextPanel.querySelector(".memory-panel-body").scrollTop = scrollTop;
    if (panelKey && !nextPanel) {
      const returnTarget = [...document.querySelectorAll('[data-action="open-memory-record"]')].find(item => `record:${item.dataset.memoryId}` === panelKey)
        || document.querySelector('[data-action="open-memory-settings"]');
      returnTarget?.focus({ preventScroll: true }); return;
    }
    const target = field ? [...document.querySelectorAll("[data-field]")].find(item => item.dataset.field === field) : action === "set-memory-enabled" ? document.querySelector('[data-action="set-memory-enabled"]') : null;
    const panelTarget = nextPanel && action ? [...nextPanel.querySelectorAll("[data-action]")].find(item => item.dataset.action === action) : null;
    const fallback = nextPanel && !nextPanel.contains(document.activeElement)
      ? nextPanel.querySelector('[data-field="memory.editContent"]') || nextPanel.querySelector('[data-action="close-memory-panel"]') : null;
    (target || panelTarget || fallback)?.focus({ preventScroll: true });
    if (selection) target?.setSelectionRange(...selection);
  };
}
