export function defaultCommandSearchText(item) {
  return [
    item?.title,
    item?.subtitle,
    item?.group,
    ...(Array.isArray(item?.keywords) ? item.keywords : []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function buildCommandPaletteItemsModel({
  state = {},
  getSelectedSessionInventoryItem = () => null,
  getMissionInventoryLabels = (mission) => ({ title: mission?.title || mission?.session_id || "", subtitle: mission?.status || "" }),
  getSessionInventoryLabels = (session) => ({ title: session?.title || session?.session_id || "", subtitle: session?.status || "" }),
  switchDesktopNav = () => {},
  loadRuntimeSummary = async () => {},
  loadDashboardSummary = async () => {},
  loadRegistry = async () => {},
  loadWorkspaceData = async () => {},
  openWorkspaceFocusPanel = () => {},
  openSessionFromCommand = () => {},
  openTaskActivityRail = () => {},
  focusTaskGate,
  setPendingWorkspaceFocus,
  applyPendingWorkspaceFocus,
  render = () => {},
  extraItems = [],
} = {}) {
  const selected = getSelectedSessionInventoryItem();
  const selectedLabels = selected?.mission_projection || selected?.mission_snapshot || selected?.mission_spec
    ? getMissionInventoryLabels(selected)
    : selected
      ? getSessionInventoryLabels(selected)
      : null;

  const items = [
    {
      key: "nav:orchestrator",
      group: "Navigate",
      title: "Go to Orchestrator",
      subtitle: "Chat-first mission steering",
      keywords: ["studio v2", "orchestrator", "dag", "subagent", "model"],
      run: () => switchDesktopNav("orchestrator"),
    },
    {
      key: "nav:missions",
      group: "Navigate",
      title: "Go to Missions",
      subtitle: "Mission workspace inventory",
      keywords: ["workspace", "mission"],
      run: () => switchDesktopNav("missions"),
    },
    {
      key: "nav:sessions",
      group: "Navigate",
      title: "Go to Sessions",
      subtitle: "Session inventory and archived work",
      keywords: ["session", "inventory"],
      run: () => switchDesktopNav("sessions"),
    },
    {
      key: "nav:dashboard",
      group: "Navigate",
      title: "Go to Dashboard",
      subtitle: "Unified runtime dashboard and operator backlog",
      keywords: ["dashboard", "observability", "runtime", "backlog", "health"],
      run: async () => {
        state.activeNav = "dashboard";
        await Promise.all([loadRuntimeSummary(false), loadDashboardSummary(false)]);
        render();
      },
    },
    {
      key: "nav:templates",
      group: "Navigate",
      title: "Go to Templates",
      subtitle: "Template authoring workspace",
      keywords: ["template", "dag", "planner"],
      run: () => switchDesktopNav("templates"),
    },
    {
      key: "nav:agents",
      group: "Navigate",
      title: "Go to Subagents",
      subtitle: "Hosted subagent bindings and runtime intent",
      keywords: ["agent", "subagent", "workflow", "delegation"],
      run: async () => {
        state.activeNav = "agents";
        await loadRuntimeSummary(false);
        render();
      },
    },
    {
      key: "nav:registry",
      group: "Navigate",
      title: "Go to Registry",
      subtitle: "Agent profiles and skills",
      keywords: ["skill", "profile"],
      run: async () => {
        state.activeNav = "registry";
        await loadRegistry(false);
        render();
      },
    },
    {
      key: "nav:settings",
      group: "Navigate",
      title: "Go to Settings",
      subtitle: "Runtime and planner ownership",
      keywords: ["runtime", "planner"],
      run: async () => {
        state.activeNav = "settings";
        await loadRuntimeSummary(false);
        render();
      },
    },
    {
      key: "workspace:compare",
      group: "Workspace",
      title: "Open Plan Compare",
      subtitle: selectedLabels ? selectedLabels.title : "Select a mission or session first",
      keywords: ["diff", "compare", "route", "version"],
      run: () => openWorkspaceFocusPanel("compare"),
    },
    {
      key: "workspace:graph",
      group: "Workspace",
      title: "Open Runtime Graph",
      subtitle: selectedLabels ? selectedLabels.title : "Select a mission or session first",
      keywords: ["graph", "runtime", "run"],
      run: () => openWorkspaceFocusPanel("graph"),
    },
    {
      key: "refresh:workspace",
      group: "Refresh",
      title: "Refresh Workspace",
      subtitle: "Templates, registry, missions, sessions, runtime",
      keywords: ["sync", "reload"],
      run: async () => {
        await loadWorkspaceData();
        state.notice = "Workspace refreshed.";
        render();
      },
    },
    {
      key: "refresh:runtime",
      group: "Refresh",
      title: "Refresh Runtime",
      subtitle: "Runtime health and agent hosting summary",
      keywords: ["agents", "health", "reload"],
      run: async () => {
        await loadRuntimeSummary(false);
        state.notice = "Runtime summary refreshed.";
        render();
      },
    },
    {
      key: "refresh:dashboard",
      group: "Refresh",
      title: "Refresh Dashboard",
      subtitle: "Dashboard summary and runtime posture",
      keywords: ["dashboard", "summary", "reload"],
      run: async () => {
        await Promise.all([loadRuntimeSummary(false), loadDashboardSummary(false)]);
        state.notice = "Dashboard refreshed.";
        render();
      },
    },
  ];

  const resolvedExtraItems = typeof extraItems === "function"
    ? extraItems({ selected, selectedLabels })
    : extraItems;
  if (Array.isArray(resolvedExtraItems)) {
    for (const extraItem of resolvedExtraItems) {
      if (extraItem && typeof extraItem === "object") {
        items.push(extraItem);
      }
    }
  }

  for (const mission of state.missions || []) {
    const labels = getMissionInventoryLabels(mission);
    items.push({
      key: `mission:${mission.session_id}`,
      group: "Mission",
      title: labels.title,
      subtitle: labels.subtitle,
      keywords: [mission.session_id, mission.status, mission.title],
      run: () => openSessionFromCommand("missions", mission.session_id),
    });
  }

  if (state.workspaceDetail?.session?.session_id === state.selectedSessionId && state.selectedSessionId) {
    items.unshift(
      {
        key: "task:approval",
        group: "Current task",
        title: "Task approval and blockers",
        subtitle: selectedLabels?.title,
        keywords: ["approval", "decision", "resume", "blocker"],
        run: () => {
          if (typeof focusTaskGate === "function") {
            return focusTaskGate();
          }
          openTaskActivityRail("task");
          setPendingWorkspaceFocus?.("task-gate");
          applyPendingWorkspaceFocus?.();
        },
      },
      {
        key: "task:evidence",
        group: "Current task",
        title: "Task evidence",
        subtitle: selectedLabels?.title,
        keywords: ["evidence", "test", "verification", "activity"],
        run: () => openTaskActivityRail("task"),
      },
      {
        key: "task:outputs",
        group: "Current task",
        title: "Task outputs",
        subtitle: selectedLabels?.title,
        keywords: ["outputs", "deliverables", "files", "download"],
        run: () => openTaskActivityRail("outputs"),
      },
    );
  }

  for (const session of state.sessions || []) {
    const labels = getSessionInventoryLabels(session);
    items.push({
      key: `session:${session.session_id}`,
      group: "Session",
      title: labels.title,
      subtitle: labels.subtitle,
      keywords: [session.session_id, session.status, session.workspace_state?.stage],
      run: () => openSessionFromCommand("sessions", session.session_id),
    });
  }

  return items;
}

export function filterCommandPaletteItems(items, query, commandSearchText = defaultCommandSearchText) {
  const list = Array.isArray(items) ? items : [];
  const normalizedQuery = String(query || "").trim().toLowerCase();
  if (!normalizedQuery) return list;
  const terms = normalizedQuery.split(/\s+/g).filter(Boolean);
  const toSearchText = typeof commandSearchText === "function" ? commandSearchText : defaultCommandSearchText;
  return list.filter((item) => {
    const text = toSearchText(item);
    return terms.every((term) => text.includes(term));
  });
}

export function getCommandPaletteSelectedIndex(items, index) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return 0;
  const numericIndex = Number.isFinite(index) ? index : 0;
  return Math.min(Math.max(numericIndex, 0), list.length - 1);
}
