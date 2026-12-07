export function createDesktopPluginManager({ bridge, escapeHtml, render, workspaceId }) {
  let items = [];
  let loading = false;
  let error = "";
  let notice = "";

  async function run(action, { pluginId, digest } = {}) {
    if (!bridge() || loading) return;
    loading = true;
    error = "";
    notice = "";
    render();
    try {
      const plugin = items.find((item) => item.plugin_id === pluginId);
      const result = await bridge().manage({ action, pluginId, digest, currentDigest: plugin?.current_digest, workspaceId: workspaceId() });
      items = action === "list" ? result.items : (await bridge().manage({ action: "list" })).items;
      if (!result.cancelled && (action === "install" || action === "rollback")) notice = "Package saved in a disabled state. Review and enable it when ready.";
    } catch (failure) {
      error = failure.message || "Plugin operation failed.";
      try { items = (await bridge().manage({ action: "list" })).items; } catch { /* retain the last inventory */ }
    } finally {
      loading = false;
      render();
    }
  }

  function panel() {
    const disabled = loading ? "disabled" : "";
    return `
      <div class="provider-connection-manager">
        <div class="registry-manager-header"><h4>Plugins</h4>
          <button class="secondary compact-button" data-action="desktop-plugin-list" ${disabled}>Refresh</button>
          <button class="primary compact-button" data-action="desktop-plugin-install" ${disabled}>Import folder</button>
        </div>
        ${error ? `<p role="alert" class="danger-text">${escapeHtml(error)}</p>` : ""}
        ${notice ? `<p role="status">${escapeHtml(notice)}</p>` : ""}
        <div class="mcp-server-list" aria-busy="${loading}">
          ${items.map((plugin) => {
            const id = escapeHtml(plugin.plugin_id);
            const versions = (plugin.versions || []).filter((item) => item.digest !== plugin.current_digest);
            const source = plugin.source === "data" ? "Imported" : plugin.source === "custom" ? "Host managed" : "Bundled";
            return `<article class="mcp-server-row">
              <div class="mcp-server-main"><span class="mcp-server-identity"><strong>${escapeHtml(plugin.name)}</strong><small>${id} · v${escapeHtml(plugin.version)} · ${source}</small></span>
                <span class="badge neutral">${escapeHtml(plugin.status)}</span></div>
              <div class="mcp-server-actions">
                ${plugin.source !== "custom" ? `<button class="mini-button" data-action="desktop-plugin-enable" data-id="${id}" ${disabled}>${plugin.enabled ? "Authorize in this workspace" : "Review & enable"}</button>` : ""}
                ${plugin.enabled ? `<button class="mini-button" data-action="desktop-plugin-disable" data-id="${id}" ${disabled}>Disable</button>` : ""}
                ${plugin.source === "data" ? `<button class="mini-button" data-action="desktop-plugin-install" data-id="${id}" ${disabled}>Update from folder</button>` : ""}
                ${versions.length ? `<select aria-label="Version to restore" data-plugin-version ${disabled}>${versions.map((item) => `<option value="${escapeHtml(item.digest)}">v${escapeHtml(item.version)} (${escapeHtml(item.digest.slice(0, 8))})</option>`).join("")}</select><button class="mini-button" data-action="desktop-plugin-rollback" data-id="${id}" ${disabled}>Restore</button>` : ""}
              </div>
              ${plugin.error ? `<p class="mcp-server-error">${escapeHtml(plugin.error)}</p>` : ""}
            </article>`;
          }).join("") || (loading ? "<p>Loading plugins…</p>" : "<p>No plugins available.</p>")}
        </div>
      </div>`;
  }

  return { run, panel, count: () => items.length };
}
