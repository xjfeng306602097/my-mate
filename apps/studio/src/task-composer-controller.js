import { buildTaskExecutionRouteRequest } from "./task-composer-model.js";
import { closeTaskComposerRouteMenu, setTaskComposerConversationModel, setTaskComposerExecutionRoute, toggleTaskComposerRouteMenu } from "./task-composer-store.js";

export function createTaskComposerController(dependencies = {}) {
  const { getComposer, setComposer, getPlanner, setPlanner, getTemplates, getSessionId, getSelectionGeneration, ownsSessionSelection, request, loadSessionWorkspace, render } = dependencies;
  function toggleRouteMenu() { setComposer(toggleTaskComposerRouteMenu(getComposer())); render(); }
  function closeRouteMenu() { if (getComposer()?.routeMenuOpen !== true) return false; setComposer(closeTaskComposerRouteMenu(getComposer())); render(); return true; }
  function syncRouteMenu(open) { setComposer({ ...getComposer(), routeMenuOpen: open }); }
  function selectConversationModel(connectionId, model) { setComposer(setTaskComposerConversationModel(getComposer(), connectionId, model)); const planner = getPlanner(); setPlanner({ ...planner, conversationProviderConnectionId: connectionId || "", conversationModel: model || "", error: null }); render(); }
  async function selectExecutionRoute(mode, templateId = null, source = "user") {
    const templates = getTemplates();
    const next = buildTaskExecutionRouteRequest({ mode, templateId, source, templates });
    setComposer(setTaskComposerExecutionRoute(getComposer(), mode, templateId || ""));
    const planner = getPlanner();
    setPlanner({ ...planner, executionRouteMode: mode, templateId: mode === "template" ? templateId || "" : "", templateLocked: mode === "template", error: null });
    const sessionId = getSessionId();
    const selectionGeneration = getSelectionGeneration?.();
    const ownsSelection = () => !ownsSessionSelection || ownsSessionSelection(sessionId, selectionGeneration);
    if (!sessionId) { render(); return; }
    render();
    try {
      await request(`/api/sessions/${encodeURIComponent(sessionId)}/execution-route`, { method: "PUT", body: JSON.stringify(next) });
      if (!ownsSelection()) return;
      setPlanner({ ...getPlanner(), error: null });
      await loadSessionWorkspace(sessionId, false, { requiresSelectedSession: true, selectionGeneration });
    } catch (error) {
      if (ownsSelection()) setPlanner({ ...getPlanner(), error: error.message || "Failed to update the Task execution route." });
    } finally {
      if (ownsSelection()) {
        setComposer(closeTaskComposerRouteMenu(getComposer()));
        render();
      }
    }
  }
  return { toggleRouteMenu, closeRouteMenu, syncRouteMenu, selectConversationModel, selectExecutionRoute };
}
