function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function defaultGetRuntimeExecutionLabel(runtime) {
  return runtime?.runtime_dispatcher?.kind || runtime?.adapter_kind || "unknown";
}

function defaultFormatRuntimeCapacityValue(current, limit) {
  return Number.isFinite(current) && Number.isFinite(limit) && limit > 0
    ? `${current} / ${limit}`
    : "n/a";
}

function defaultFormatRuntimeQueueTimeout(value) {
  if (!Number.isFinite(value) || value <= 0) return "n/a";
  if (value >= 60000 && value % 60000 === 0) return `${value / 60000}m`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}s`;
  return `${value}ms`;
}

export function renderSettingsPanelView({
  state,
  renderSystemPageTabs = () => "",
  renderTestDataPanel = () => "",
  renderGovernancePanel = () => "",
  hasDesktopCredentialVault = () => false,
  formatWorkspaceTimestamp = (value) => String(value ?? ""),
  getRuntimeExecutionLabel = defaultGetRuntimeExecutionLabel,
  formatRuntimeCapacityValue = defaultFormatRuntimeCapacityValue,
  formatRuntimeQueueTimeout = defaultFormatRuntimeQueueTimeout,
  escapeHtml = defaultEscapeHtml,
  extraSectionsHtml = "",
} = {}) {
  const runtime = state.runtimeSummary?.execution_runtime || null;
  const capacity = runtime?.node_provisioner?.capacity || null;
  const recovery = runtime?.node_provisioner?.recovery || null;
  const planner = state.runtimeSummary?.planner || null;
  const registry = state.runtimeSummary?.registry || null;
  const identity = state.security.identity;
  const canManageMembers = identity?.permissions?.includes("workspace.manage_members") === true;
  const workspace = identity?.selected_workspace || null;
  const desktopRuntime = state.desktop.runtimeStatus;
  const desktopServices = state.desktop.services || [];
  const members = state.security.members || [];
  const auditEvents = state.security.auditEvents || [];
  const agentDefinitions = state.agentDefinitions || [];

  return `
    ${renderSystemPageTabs()}
    <section class="panel settings-panel advanced-page-surface operations-page-surface">
      <div class="settings-grid">
        ${state.desktop.available ? `
        <section class="subpanel span-2 desktop-runtime-console">
          <div class="subpanel-header">
            <div><strong>Desktop Runtime</strong><p>Local services, durable storage, and sandbox Worker readiness.</p></div>
            <span class="badge ${desktopRuntime?.docker?.status === "ready" ? "success" : "warn"}">${escapeHtml(desktopRuntime?.docker?.status || "checking")}</span>
          </div>
          ${state.desktop.error ? `<div class="alert danger">${escapeHtml(state.desktop.error)}</div>` : ""}
          <div class="desktop-runtime-status-grid">
            <div class="desktop-runtime-status-list">
              ${desktopServices.map((service) => `
                <div><span class="status-dot ${service.status === "ready" ? "success" : service.status === "failed" ? "danger" : "warn"}"></span><strong>${escapeHtml(service.id)}</strong><small>${escapeHtml(service.status)}${service.managed ? " / managed" : " / external"}${service.restart_attempt ? ` / restart ${escapeHtml(String(service.restart_attempt))}` : ""}${service.next_restart_at ? ` / retry ${escapeHtml(formatWorkspaceTimestamp(service.next_restart_at))}` : ""}${service.log_file ? ` / ${escapeHtml(service.log_file)}` : ""}</small></div>
              `).join("") || '<p class="muted">No Desktop service status is available.</p>'}
            </div>
            <div class="desktop-runtime-status-list">
              ${(desktopRuntime?.images || []).map((image) => `
                <div><span class="status-dot ${image.status === "ready" ? "success" : "warn"}"></span><strong>${escapeHtml(image.id)}</strong><small>${escapeHtml(image.reference)} / ${escapeHtml(image.status)}${image.recovery ? ` / ${escapeHtml(image.recovery)}` : ""}</small></div>
              `).join("") || '<p class="muted">Worker images have not been checked.</p>'}
            </div>
          </div>
          <div class="desktop-runtime-actions">
            <button class="secondary" data-action="refresh-desktop-runtime" ${state.desktop.runtimeBusy ? "disabled" : ""}>Refresh</button>
            <button class="secondary" data-action="restart-desktop-services" ${state.desktop.runtimeBusy ? "disabled" : ""}>Restart services</button>
            <button class="primary" data-action="provision-desktop-workers" ${state.desktop.runtimeBusy || desktopRuntime?.docker?.status !== "ready" ? "disabled" : ""}>${state.desktop.runtimeBusy ? "Working..." : "Prepare Workers"}</button>
          </div>
        </section>
        ` : ""}
        ${renderTestDataPanel()}
        <details class="advanced-technical-details system-team-security span-2">
          <summary><span>Team and security</span><small>API token, Workspace members, and the security audit log</small></summary>
          <div class="system-details-stack">
        <section class="subpanel span-2 security-console" data-security-console="true">
          <div class="subpanel-header">
            <div>
              <strong>Identity And Workspace</strong>
              <p>${escapeHtml(identity ? `${identity.principal.display_name} (${identity.principal.principal_id})` : "Identity unavailable")}</p>
            </div>
            <span class="badge ${identity ? "success" : "danger"}">${escapeHtml(workspace?.role || "signed out")}</span>
          </div>
          <div class="security-auth-row">
            <label class="field grow"><span>API Token</span><input type="password" data-field="security.apiKey" value="${escapeHtml(state.security.apiKey)}" placeholder="${hasDesktopCredentialVault() && state.security.credentialConfigured ? "Configured securely (enter to replace)" : "Paste API token"}" autocomplete="off" /></label>
            <button class="secondary" data-action="save-security-settings">Save token</button>
            ${hasDesktopCredentialVault() && state.security.credentialConfigured ? '<button class="secondary danger" data-action="clear-security-settings">Clear token</button>' : ""}
            <button class="icon-button" data-action="refresh-security" title="Refresh identity" aria-label="Refresh identity">Ref</button>
          </div>
          <p class="security-token-storage muted">${escapeHtml(
            state.security.credentialStorage === "encrypted"
              ? "Stored in this desktop user's encrypted credential vault."
              : state.security.credentialStorage === "loading"
                ? "Checking encrypted desktop credential storage..."
              : state.security.credentialStorage === "migration_failed"
                ? "Encrypted credential migration failed; the previous browser token remains available until it can be migrated."
                : state.security.credentialStorage === "unavailable"
                  ? "Desktop secure storage is unavailable. Use a host with OS credential encryption to save a token."
                  : "Browser development mode stores this token in local storage.",
          )}</p>
          <div class="workspace-segments" role="tablist" aria-label="Workspace">
            ${(identity?.available_workspaces || []).map((membership) => `
              <button
                class="workspace-segment ${membership.workspace_id === workspace?.workspace_id ? "selected" : ""}"
                data-action="select-security-workspace"
                data-workspace-id="${escapeHtml(membership.workspace_id)}"
                role="tab"
                aria-selected="${membership.workspace_id === workspace?.workspace_id ? "true" : "false"}"
              >${escapeHtml(membership.workspace_name)} <small>${escapeHtml(membership.role)}</small></button>
            `).join("") || '<span class="muted">No workspace memberships.</span>'}
          </div>
        </section>
        <section class="subpanel span-2 security-members" data-security-members="true">
          <div class="subpanel-header">
            <strong>Workspace Members</strong>
            <span class="badge neutral">${escapeHtml(String(members.length))} members</span>
          </div>
          <div class="security-member-list">
            ${members.map((member) => `
              <div class="security-member-row">
                <div><strong>${escapeHtml(member.display_name)}</strong><small>${escapeHtml(member.principal_id)} / ${escapeHtml(member.status)}</small></div>
                <div class="role-segments" role="group" aria-label="Role for ${escapeHtml(member.display_name)}">
                  ${["owner", "admin", "operator", "viewer"].map((role) => `
                    <button class="role-segment ${member.role === role ? "selected" : ""}" data-action="set-security-member-role" data-principal-id="${escapeHtml(member.principal_id)}" data-role="${role}" ${canManageMembers ? "" : "disabled"}>${role}</button>
                  `).join("")}
                </div>
              </div>
            `).join("") || '<p class="muted">No members in this workspace.</p>'}
          </div>
        </section>
        <section class="subpanel span-2 security-audit" data-security-audit="true">
          <div class="subpanel-header">
            <strong>Security Audit</strong>
            <span class="badge ${state.security.auditChainVerified ? "success" : "danger"}">${state.security.auditChainVerified ? "Chain verified" : "Chain unverified"}</span>
          </div>
          <div class="security-audit-list">
            ${auditEvents.slice(0, 30).map((event) => `
              <div class="security-audit-row">
                <span class="status-dot ${event.outcome === "allowed" ? "success" : event.outcome === "denied" ? "danger" : "warn"}"></span>
                <div><strong>${escapeHtml(event.action)}</strong><small>${escapeHtml(event.principal_id)} / ${escapeHtml(new Date(event.created_at).toLocaleString())}</small></div>
                <span class="badge ${event.outcome === "allowed" ? "success" : event.outcome === "denied" ? "danger" : "warn"}">${escapeHtml(event.outcome)}</span>
              </div>
            `).join("") || '<p class="muted">No security audit events.</p>'}
          </div>
        </section>
          </div>
        </details>
        <details class="advanced-technical-details system-governance span-2">
          <summary><span>Change governance</span><small>Approval rules for Agent, Workflow, and Skill changes</small></summary>
          ${renderGovernancePanel(true)}
        </details>
        <details class="advanced-technical-details operations-diagnostics">
          <summary><span>Runtime diagnostics</span><small>Dispatcher, Planner, and Registry details</small></summary>
          <div class="system-diagnostics-actions"><button class="secondary" data-action="refresh-runtime" ${state.runtimeLoading ? "disabled" : ""}>${state.runtimeLoading ? "Refreshing..." : "Refresh runtime"}</button></div>
          <div class="advanced-technical-grid">
        <section class="subpanel">
          <div class="subpanel-header"><strong>Native Agent Runtime</strong></div>
          <div class="rail-kv-list">
            <div><strong>Dispatcher</strong><span>${escapeHtml(getRuntimeExecutionLabel(runtime))}</span></div>
            <div><strong>Health</strong><span>${escapeHtml(runtime?.runtime_health?.status || "unknown")}</span></div>
            <div><strong>Detail</strong><span>${escapeHtml(runtime?.runtime_health?.detail || "No runtime detail.")}</span></div>
            <div><strong>Workers</strong><span>${escapeHtml(formatRuntimeCapacityValue(capacity?.active_workers, capacity?.max_concurrent_workers))}</span></div>
            <div><strong>Queue</strong><span>${escapeHtml(formatRuntimeCapacityValue(capacity?.queue_depth, capacity?.queue_limit))}</span></div>
            <div><strong>Queue Timeout</strong><span>${escapeHtml(formatRuntimeQueueTimeout(capacity?.queue_timeout_ms))}</span></div>
            <div><strong>Cleanup</strong><span>${escapeHtml(`${recovery?.cleanup_pending ?? 0} pending / ${recovery?.cleanup_failed ?? 0} failed`)}</span></div>
            <div><strong>Reconciliation</strong><span>${escapeHtml(`${recovery?.last_reconciliation_status || "not run"}${recovery?.last_reconciliation_at ? ` at ${recovery.last_reconciliation_at}` : ""}`)}</span></div>
            <div><strong>Containers</strong><span>${escapeHtml(`${recovery?.discovered_containers ?? 0} found / ${recovery?.removed_containers ?? 0} removed / ${recovery?.orphan_containers ?? 0} orphaned`)}</span></div>
          </div>
        </section>
        <section class="subpanel">
          <div class="subpanel-header"><strong>Planner</strong></div>
          <div class="rail-kv-list">
            <div><strong>Provider</strong><span>${escapeHtml(planner?.provider_name || planner?.provider_id || "unknown")}</span></div>
            <div><strong>Fallback</strong><span>${escapeHtml(planner?.fallback_provider_name || planner?.fallback_provider_id || "unknown")}</span></div>
            <div><strong>LLM Model</strong><span>${escapeHtml(planner?.llm_model || "n/a")}</span></div>
            <div><strong>Registered</strong><span>${escapeHtml((planner?.registered_provider_ids || []).join(", ") || "none")}</span></div>
          </div>
        </section>
        <section class="subpanel">
          <div class="subpanel-header"><strong>Registry</strong></div>
          <div class="rail-kv-list">
            <div><strong>Agent Definitions</strong><span>${escapeHtml(String(agentDefinitions.length))}</span></div>
            <div><strong>Active Agents</strong><span>${escapeHtml(String(agentDefinitions.filter((agent) => agent.status === "active").length))}</span></div>
            <div><strong>Skills</strong><span>${escapeHtml(String(registry?.skill_count ?? 0))}</span></div>
            <div><strong>Templates</strong><span>${escapeHtml(String(registry?.template_count ?? 0))}</span></div>
          </div>
        </section>
          </div>
        </details>
        ${extraSectionsHtml || ""}
      </div>
    </section>
  `;
}
