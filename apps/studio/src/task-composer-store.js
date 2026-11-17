export function createTaskComposerState(overrides = {}) {
  return {
    routeMenuOpen: false,
    routeQuery: "",
    conversationProviderConnectionId: "",
    conversationModel: "",
    executionRouteMode: "auto",
    templateId: "",
    templateLocked: false,
    ...overrides,
  };
}

export function toggleTaskComposerRouteMenu(state = {}) {
  return { ...state, routeMenuOpen: state.routeMenuOpen !== true };
}

export function closeTaskComposerRouteMenu(state = {}) {
  return { ...state, routeMenuOpen: false, routeQuery: "" };
}

export function setTaskComposerConversationModel(state = {}, connectionId = "", model = "") {
  return {
    ...state,
    conversationProviderConnectionId: connectionId || "",
    conversationModel: model || "",
  };
}

export function setTaskComposerExecutionRoute(state = {}, mode = "auto", templateId = "") {
  return {
    ...state,
    executionRouteMode: mode,
    templateId: mode === "template" ? templateId || "" : "",
    templateLocked: mode === "template",
    routeMenuOpen: false,
    routeQuery: "",
  };
}

export function setTaskComposerRouteQuery(state = {}, query = "") {
  return { ...state, routeQuery: String(query || "") };
}
