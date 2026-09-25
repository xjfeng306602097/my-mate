export function createMcpSettingsActions({ state, render, buildMcpServerPayload, desktopHost, request, editorFromMcpServer, loadRegistry }) {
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
  } finally {
    state.registryDisabling = false;
    render();
  }
}
  return { saveMcpServer, testMcpServer, setMcpServerEnabled };
}
