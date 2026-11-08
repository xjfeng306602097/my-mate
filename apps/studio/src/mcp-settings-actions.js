export function renderAutomationSettings({ state, desktopHost, escapeHtml }) {
  const desktopAvailable = typeof desktopHost?.mcp?.configure === "function";
  const busy = state.registryLoading || state.registrySaving || state.registryDisabling || Boolean(state.mcpServerTestingId);
  let desktopControlStatus = "Check controller status.";
  if (state.desktopControl?.paused) desktopControlStatus = "Paused for you · Agents cannot use the operating system desktop.";
  else if (state.desktopControl?.busy) desktopControlStatus = "An Agent owns Desktop control.";
  else if (state.desktopControl) desktopControlStatus = "Available · First action must inspect Desktop.";
  if (state.desktopControlLoading) desktopControlStatus = state.desktopControlAction === "pause"
    ? "Stopping desktop actions · Wait for confirmation before using the desktop."
    : state.desktopControlAction === "resume" ? "Resuming · The next action must inspect Desktop again." : "Checking controller status...";
  return `
    <section class="subpanel span-2 automation-settings" aria-labelledby="automation-settings-title">
      <div class="subpanel-header"><div><strong id="automation-settings-title">Browser &amp; Computer Use</strong><p>Choose which local automation capabilities Agents may request in this Workspace.</p></div></div>
      ${[
        ["playwright", "Browser Use", "Operate a separate browser for each conversation. Your personal browser profile is not shared."],
        ["windows-desktop", "Computer Use", "Read and interact with Windows apps. Desktop control is shared; use it only when needed."],
      ].map(([presetId, label, description]) => {
        const preset = state.mcpConnectorPresets.find(item => item.preset_id === presetId);
        const server = state.mcpServers.find(item => item.server_id === preset?.server?.server_id || item.server_id === presetId);
        const enabled = server?.enabled === true;
        const enabling = state.automationEnablingId === presetId;
        const testing = state.mcpServerTestingId === server?.server_id;
        const unavailable = !state.registryLoading && !server && !preset;
        const status = state.registryLoading ? "Checking configuration..." : enabling && (!enabled || server.status !== "ready") ? "Starting · waiting for Desktop confirmation or driver startup..." : !enabled ? "Off" : server.status === "error" ? "Enabled · connection failed" : server.status === "ready" ? "Enabled · connection verified" : server.status === "connecting" ? "Enabled · connecting" : "Enabled · not connected";
        return `<article class="automation-setting" data-automation="${presetId}">
          <div class="automation-setting-copy"><strong>${label}</strong><p>${description}</p><small>${unavailable ? "Connector unavailable. Refresh settings or update the local service." : escapeHtml(status)}${server?.discovered_tools?.length ? ` · ${server.discovered_tools.length} discovered tools` : ""}</small>${server?.last_error ? `<p class="mcp-server-error">${escapeHtml(server.last_error)}</p>` : ""}</div>
          <div class="automation-setting-actions">
            ${enabled ? `<button class="mini-button" data-action="test-mcp-server" data-id="${escapeHtml(server.server_id)}" ${busy || !desktopAvailable ? "disabled" : ""}>${testing ? "Testing..." : "Test connection"}</button>` : ""}
            <button type="button" class="automation-switch" role="switch" aria-label="${label}" aria-checked="${enabled}" aria-busy="${enabling}" data-action="toggle-automation" data-preset-id="${presetId}" data-enabled="${!enabled}" ${busy || unavailable || !enabled && !desktopAvailable ? "disabled" : ""}><span aria-hidden="true"></span><span>${enabling ? "Starting..." : enabled ? "On" : "Off"}</span></button>
          </div>
        </article>`;
      }).join("")}
      ${typeof desktopHost?.mcp?.control === "function" ? `<div class="automation-setting" aria-label="Desktop controller"><div class="automation-setting-copy"><strong>Desktop controller</strong><p>${desktopControlStatus}</p></div><div class="automation-setting-actions"><button type="button" class="mini-button" data-action="desktop-control" data-control-action="status" ${state.desktopControlLoading ? "disabled" : ""}>Refresh</button><button type="button" class="mini-button" data-action="desktop-control" data-control-action="pause" ${state.desktopControlLoading ? "disabled" : ""}>Take control</button><button type="button" class="mini-button" data-action="desktop-control" data-control-action="resume" ${state.desktopControlLoading || !state.desktopControl?.paused ? "disabled" : ""}>Resume model</button></div></div>` : ""}
      <details class="automation-settings-note"><summary>Permissions and startup details</summary><p>${desktopAvailable ? "Turning on requires Desktop confirmation and may download the pinned driver." : "Open My Mate Desktop to turn on local automation. Web Studio cannot launch local drivers."} Turning off closes the connector's automation sessions and blocks new calls. Agent tool permissions and action approvals still apply; enabling is not unrestricted access. Computer Use currently relies on UI accessibility, not model screenshot vision.</p></details>
    </section>
  `;
}

export function createMcpSettingsActions({ state, render, buildMcpServerPayload, desktopHost, request, editorFromMcpServer, loadRegistry }) {
async function controlDesktop(action) {
  if (!["status", "pause", "resume"].includes(action) || state.desktopControlLoading || typeof desktopHost?.mcp?.control !== "function") return;
  state.desktopControlLoading = true;
  state.desktopControlAction = action;
  state.error = null;
  state.notice = null;
  render();
  try {
    state.desktopControl = await desktopHost.mcp.control({ action });
    if (action !== "status") state.notice = action === "pause" ? "Desktop is paused for you. Active desktop drivers have stopped." : "Computer Use resumed. The next model action must inspect Desktop again.";
  } catch (error) {
    state.error = error.message || "Desktop controller state could not be confirmed.";
  } finally {
    state.desktopControlLoading = false;
    state.desktopControlAction = null;
    render();
  }
}
function trackAutomationStartup(serverId) {
  if (!["playwright", "windows-desktop"].includes(serverId)) return () => {};
  state.automationEnablingId = serverId;
  let refreshing = false;
  let stopped = false;
  const timer = setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const response = await request("/api/registry/mcp-servers");
      if (!stopped) {
        state.mcpServers = response.items || [];
        render();
      }
    } catch {
    } finally {
      refreshing = false;
    }
  }, 1000);
  return () => {
    stopped = true;
    clearInterval(timer);
    if (state.automationEnablingId === serverId) state.automationEnablingId = "";
  };
}
async function setAutomationEnabled(presetId, enabled) {
  if (!["playwright", "windows-desktop"].includes(presetId)) return;
  if (state.registryLoading || state.registrySaving || state.registryDisabling || state.mcpServerTestingId) return;
  const preset = state.mcpConnectorPresets.find(item => item.preset_id === presetId);
  const server = state.mcpServers.find(item => item.server_id === preset?.server?.server_id || item.server_id === presetId);
  if (enabled && typeof desktopHost?.mcp?.configure !== "function") {
    state.error = "Open My Mate Desktop to enable local automation.";
    render();
    return;
  }
  if (server) {
    if (server.enabled === enabled) return;
    return setMcpServerEnabled(server.server_id, enabled);
  }
  if (!enabled) return;
  if (!preset || typeof desktopHost?.mcp?.configure !== "function") {
    state.error = preset ? "Open My Mate Desktop to enable local automation." : "Automation connector unavailable. Refresh settings or update the local service.";
    render();
    return;
  }
  state.registrySaving = true;
  state.error = null;
  state.notice = null;
  const stopTracking = trackAutomationStartup(presetId);
  render();
  try {
    const saved = await desktopHost.mcp.configure({
      operation: "upsert", workspaceId: state.security.workspaceId || "default",
      config: { ...structuredClone(preset.server), enabled: true, approve_permission_scopes: true },
    });
    state.notice = saved.status === "error"
      ? `Enabled ${saved.name}, but connection failed: ${saved.last_error || "unknown error"}`
      : `Enabled ${saved.name}. Agent permissions and action approvals still apply.`;
  } catch (error) {
    state.error = error.message || "Failed to enable local automation.";
  } finally {
    stopTracking();
    await loadRegistry(false);
    state.registrySaving = false;
    render();
  }
}

async function saveMcpServer() {
  const draft = buildMcpServerPayload();
  if (!draft.ok) {
    state.error = draft.message;
    state.notice = null;
    render();
    return;
  }
  state.registrySaving = true;
  state.error = null;
  state.notice = null;
  render();
  try {
    draft.payload.approve_permission_scopes = draft.payload.enabled !== false;
    const saved = draft.payload.transport === "stdio"
      ? await desktopHost.mcp.configure({ operation: "upsert", workspaceId: state.security.workspaceId || "default", config: draft.payload })
      : await request("/api/registry/mcp-servers", { method: "POST", body: JSON.stringify(draft.payload) });
    state.registryEditor.mcpServer = editorFromMcpServer(saved);
    state.ui.mcpServerModalOpen = false;
    state.notice = saved.status === "error"
      ? `Saved ${saved.name}, but connection failed: ${saved.last_error || "unknown error"}`
      : `Saved MCP server ${saved.name}`;
    await loadRegistry(false);
  } catch (error) {
    state.error = error.message || "Failed to save MCP server.";
  } finally {
    state.registrySaving = false;
    render();
  }
}

async function testMcpServer(serverId = state.registryEditor.mcpServer.serverId) {
  const id = serverId.trim();
  const server = state.mcpServers.find((item) => item.server_id === id);
  if (!server) {
    state.error = "Save the MCP server before testing it.";
    render();
    return;
  }
  state.mcpServerTestingId = id;
  state.error = null;
  state.notice = null;
  render();
  try {
    const updated = server.transport === "stdio"
      ? await desktopHost.mcp.configure({ operation: "test", workspaceId: state.security.workspaceId || "default", serverId: id })
      : await request(`/api/registry/mcp-servers/${encodeURIComponent(id)}/test`, { method: "POST", body: JSON.stringify({}) });
    state.notice = `${updated.name} discovered ${(updated.discovered_tools || []).length} MCP tool(s).`;
    state.registryEditor.mcpServer = editorFromMcpServer(updated);
    await loadRegistry(false);
  } catch (error) {
    state.error = error.message || "MCP connection test failed.";
    await loadRegistry(false);
  } finally {
    state.mcpServerTestingId = "";
    render();
  }
}

async function setMcpServerEnabled(serverId, enabled) {
  const server = state.mcpServers.find((item) => item.server_id === serverId);
  if (!server) return;
  state.registryDisabling = true;
  state.error = null;
  state.notice = null;
  const stopTracking = enabled ? trackAutomationStartup(serverId) : () => {};
  render();
  try {
    const updated = enabled && server.transport === "stdio"
      ? await desktopHost.mcp.configure({ operation: "enable", workspaceId: state.security.workspaceId || "default", serverId })
      : await request(`/api/registry/mcp-servers/${encodeURIComponent(serverId)}/${enabled ? "enable" : "disable"}`, {
          method: "POST",
          body: JSON.stringify({ approve_permission_scopes: enabled }),
        });
    state.notice = `${updated.name} is ${updated.enabled ? "enabled" : "disabled"}.`;
    state.ui.mcpServerModalOpen = false;
    await loadRegistry(false);
  } catch (error) {
    state.error = error.message || `Failed to ${enabled ? "enable" : "disable"} MCP server.`;
    await loadRegistry(false);
  } finally {
    stopTracking();
    state.registryDisabling = false;
    render();
  }
}
  return { saveMcpServer, testMcpServer, setMcpServerEnabled, setAutomationEnabled, controlDesktop };
}
