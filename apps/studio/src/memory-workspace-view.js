import { renderMemoryRecordRow, renderMemoryRecordPanel, renderMemoryManagementPanel } from "./memory-management-panel.js";

export function renderMemoryControl({ state, escapeHtml, showManagementLink = true, compact = false }) {
  const settings = state.memory.settings;
  const workspaceId = state.security.workspaceId || "default";
  const ready = Boolean(settings && settings.workspace_id === workspaceId);
  const enabled = ready && settings.enabled !== false;
  const canWrite = !state.security.identity || state.security.identity.permissions?.includes("memory.write");
  let switchLabel = enabled ? "On" : "Off";
  if (state.memory.saving) switchLabel = "Saving...";
  if (!ready) switchLabel = "Unavailable";
  if (state.memory.settingsLoading) switchLabel = "Loading...";
  if (compact) return `<div class="memory-overview" aria-label="Memory settings">
    <div><strong><span class="memory-status-dot ${enabled ? "is-on" : ""}" aria-hidden="true"></span>${!ready ? state.memory.settingsError || state.memory.coreUnavailable ? "Memory unavailable" : "Loading Memory…" : enabled ? "Memory is on" : "Memory is paused"}</strong><p>${!ready ? "Your saved memories will appear here when available." : enabled ? "Useful preferences and facts carry into your next conversation." : "Your saved memories stay here. Turn Memory on to use them in chats."}</p></div>
    <button type="button" class="automation-switch" role="switch" aria-label="Use memory" aria-checked="${enabled}" aria-busy="${Boolean(state.memory.saving || state.memory.settingsLoading)}" data-action="set-memory-enabled" data-enabled="${!enabled}" ${!ready || !canWrite || state.memory.saving || state.memory.settingsLoading ? "disabled" : ""}><span aria-hidden="true"></span><span>${switchLabel}</span></button>
    ${state.memory.settingsError ? `<p class="alert warn" role="status">${escapeHtml(state.memory.settingsError)} <button type="button" class="secondary" data-action="refresh-memory-settings">Retry</button></p>` : ""}
  </div>`;
  return `<section class="subpanel memory-control" aria-label="Memory settings">
    <div class="subpanel-header"><div><h3>Memory</h3><p>Save and use preferences and facts across chats in this Workspace.</p></div>
      <button type="button" class="automation-switch" role="switch" aria-label="Use memory" aria-checked="${enabled}" aria-busy="${Boolean(state.memory.saving || state.memory.settingsLoading)}" data-action="set-memory-enabled" data-enabled="${!enabled}" ${!ready || !canWrite || state.memory.saving || state.memory.settingsLoading ? "disabled" : ""}><span aria-hidden="true"></span><span>${switchLabel}</span></button>
    </div>
    <p>${ready && !enabled ? "Memory is off. Chats will not save or use long-term memory. Saved memories are kept so you can review, delete, or use them after turning Memory back on." : "When off, My Mate stops saving and using long-term memory. Your current conversation remains available."}</p>
    <small>Applies to this Workspace.${!canWrite ? " A Workspace member with Memory write permission can change this setting." : ""}</small>
    ${state.memory.settingsError ? `<p class="alert warn" role="status">${escapeHtml(state.memory.settingsError)} <button type="button" class="secondary" data-action="refresh-memory-settings">Retry</button></p>` : ""}
    ${showManagementLink ? `<button type="button" class="product-advanced-link" data-action="switch-nav" data-nav="memory">Manage saved memories</button>` : ""}
  </section>`;
}

export function renderMemoryWorkspaceView({ state, escapeHtml, renderMemoryOnboarding, formatWorkspaceTimestamp, renderMemoryRecommendationListContent }) {
  const retrieval = state.memory.retrievalStatus;
  const embedding = retrieval?.embedding || null;
  const knowledge = state.memory.knowledgeStatus;
  const result = state.memory.searchResult;
  const hits = Array.isArray(result?.hits) ? result.hits : [];
  const settings = state.memory.settings;
  const preferences = state.memory.settingsDraft || settings;
  const observability = state.memory.observability;
  const intelligenceEvaluation = state.memory.intelligenceEvaluation;
  const maintenance = state.memory.maintenance;
  const maintenanceSweep = state.memory.maintenanceSweep;
  const effectiveness = state.memory.effectiveness;
  const funnels = Array.isArray(state.memory.funnel?.items) ? state.memory.funnel.items : [];
  const operations = state.memory.operations;
  const integrity = operations?.last_integrity || null;
  const contexts = Array.isArray(state.memory.contexts?.items) ? state.memory.contexts.items : [];
  const overlays = Array.isArray(state.memory.overlays?.items) ? state.memory.overlays.items : [];
  const recommendations = Array.isArray(state.memory.recommendations?.recommendations)
    ? state.memory.recommendations.recommendations
    : [];
  const records = state.memory.records || [];
  const coreUnavailable = state.memory.coreUnavailable === true;
  const loading = state.memoryLoading || !settings && !coreUnavailable;
  const candidates = state.memory.candidates || [];
  const collections = state.memory.collections || [];
  const sharedViews = state.memory.sharedViews || [];
  const conflicts = state.memory.conflicts || [];
  const externalSources = state.memory.externalSources || [];
  const currentMemoryWorkspaceId = retrieval?.workspace_id || state.security.workspaceId || "default";
  const ownedCollections = collections.filter((item) => item.owner_workspace_id === currentMemoryWorkspaceId && item.status === "active");
  const settingsBody = state.memory.panel === "settings" ? `
      ${sharedViews.length ? `<section class="memory-recommendation-section">
        <div class="memory-results-heading"><strong>Shared Memory</strong><small>${sharedViews.length} available from Team or Organization collections</small></div>
        ${sharedViews.map((view) => {
          const memory = view.projected_memory;
          const editingSuggestion = state.memory.suggestionShareId === view.share.share_id;
          return `<article class="memory-recommendation-row"><div><div class="memory-record-meta"><span class="badge neutral">${escapeHtml(view.collection.kind)}</span><small>${escapeHtml(`${view.collection.name} / ${view.share.source_workspace_id} / v${memory.version}`)}</small></div><p>${escapeHtml(memory.content)}</p><small>${escapeHtml(`Sharing: ${view.share.mode} / ${view.share.version_policy} / ${view.freshness}`)}</small>${editingSuggestion ? `<textarea rows="3" data-field="memory.suggestionContent">${escapeHtml(state.memory.suggestionContent)}</textarea>` : ""}</div><div class="memory-record-actions"><span class="badge ${view.freshness === "current" ? "success" : "warn"}">${escapeHtml(view.freshness)}</span>${view.share.mode === "suggest_changes" ? editingSuggestion ? `<button class="secondary" data-action="cancel-memory-suggestion">Cancel</button><button class="primary" data-action="submit-memory-suggestion" ${!state.memory.suggestionContent.trim() ? "disabled" : ""}>Send</button>` : `<button class="secondary" data-action="prepare-memory-suggestion" data-share-id="${escapeHtml(view.share.share_id)}" data-content="${escapeHtml(memory.content)}">Suggest change</button>` : ""}</div></article>`;
        }).join("") || '<p class="muted">No Memory has been shared into this Workspace.</p>'}
      </section>` : ""}
      ${candidates.length ? `<section class="memory-review-section">
        <div class="memory-results-heading"><strong>Pending review</strong><small>${candidates.length} candidate${candidates.length === 1 ? "" : "s"}</small></div>
        ${candidates.map((candidate) => `<article class="memory-candidate-row">
          <div><div class="memory-record-meta"><span class="badge ${candidate.risk === "high" ? "warn" : "neutral"}">${escapeHtml(candidate.risk)} risk</span><small>${escapeHtml(`${candidate.operation} / ${candidate.proposed_memory?.scope_kind || "workspace"}:${candidate.proposed_memory?.scope_id || candidate.workspace_id}`)}</small></div><p>${escapeHtml(candidate.proposed_memory?.content || candidate.rationale)}</p><small>${escapeHtml(candidate.rationale)}</small></div>
          <div class="memory-record-actions"><button class="secondary" data-action="reject-memory-candidate" data-candidate-id="${escapeHtml(candidate.candidate_id)}">Reject</button><button class="primary" data-action="approve-memory-candidate" data-candidate-id="${escapeHtml(candidate.candidate_id)}">Approve</button></div>
        </article>`).join("") || '<p class="muted">No inferred memory is waiting for review.</p>'}
      </section>` : ""}
      ${recommendations.length && settings?.enabled !== false ? `<details class="memory-advanced-section memory-recommendation-section"><summary>Suggestions for this task</summary>
        <div class="memory-results-heading"><strong>Current Task recommendations</strong><small>${settings?.enabled === false ? "Memory is off; recommendations are paused" : state.memory.recommendations ? `${recommendations.length} relevant memories` : "Select a Task to inspect"}</small></div>
        <div data-memory-recommendation-list>${settings?.enabled === false ? '<p class="muted">Turn Memory on in Settings to use saved memories in replies.</p>' : renderMemoryRecommendationListContent()}</div>
      </details>` : ""}
      ${settings?.enabled !== false && state.memory.onboarding?.status !== "in_progress" ? `<details class="memory-advanced-section" ${memoryDisclosure(state, "guided")}><summary>Optional guided setup</summary>${renderMemoryOnboarding()}</details>` : ""}
      ${renderMemoryMcpConnection(state.memory.mcpConnection, escapeHtml, state)}
      <details class="memory-advanced-section" ${memoryDisclosure(state, "sharing")}>
        <summary>Team, Organization, and external knowledge</summary>
        <div class="memory-collaboration-grid">
          <section><div class="memory-results-heading"><strong>Collections</strong><small>${collections.length}</small></div>${collections.map((item) => `<p><span class="badge neutral">${escapeHtml(item.kind)}</span> <strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(` ${item.member_workspace_ids.length} Workspaces / owner ${item.owner_workspace_id}`)}</small></p>`).join("") || '<p class="muted">No collection yet.</p>'}<label><span>Name</span><input data-field="memory.collection.name" value="${escapeHtml(state.memory.collectionDraft.name)}" /></label><label><span>Kind</span><select data-field="memory.collection.kind"><option value="team" ${state.memory.collectionDraft.kind === "team" ? "selected" : ""}>Team</option><option value="organization" ${state.memory.collectionDraft.kind === "organization" ? "selected" : ""}>Organization</option></select></label><label><span>Member Workspace IDs</span><input data-field="memory.collection.members" value="${escapeHtml(state.memory.collectionDraft.members)}" placeholder="workspace-a, workspace-b" /></label><button class="primary" data-action="create-memory-collection" ${!state.memory.collectionDraft.name.trim() ? "disabled" : ""}>Create collection</button></section>
          <section><div class="memory-results-heading"><strong>Publish Memory</strong><small>Normal sensitivity only</small></div><label><span>Collection</span><select data-field="memory.share.collectionId"><option value="">Select</option>${ownedCollections.map((item) => `<option value="${escapeHtml(item.collection_id)}" ${state.memory.shareDraft.collectionId === item.collection_id ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</select></label><label><span>Memory</span><select data-field="memory.share.memoryId"><option value="">Select</option>${records.filter((item) => item.status === "active" && item.sensitivity === "normal").map((item) => `<option value="${escapeHtml(item.memory_id)}" ${state.memory.shareDraft.memoryId === item.memory_id ? "selected" : ""}>${escapeHtml(item.content.slice(0, 80))}</option>`).join("")}</select></label><label><span>Target Workspace IDs</span><input data-field="memory.share.targets" value="${escapeHtml(state.memory.shareDraft.targets)}" /></label><label><span>Mode</span><select data-field="memory.share.mode"><option value="read_only" ${state.memory.shareDraft.mode === "read_only" ? "selected" : ""}>Read only</option><option value="suggest_changes" ${state.memory.shareDraft.mode === "suggest_changes" ? "selected" : ""}>Suggest changes</option></select></label><label><span>Version</span><select data-field="memory.share.versionPolicy"><option value="pinned" ${state.memory.shareDraft.versionPolicy === "pinned" ? "selected" : ""}>Pinned</option><option value="follow_latest" ${state.memory.shareDraft.versionPolicy === "follow_latest" ? "selected" : ""}>Follow latest</option></select></label><button class="primary" data-action="create-memory-share" ${!state.memory.shareDraft.collectionId || !state.memory.shareDraft.memoryId || !state.memory.shareDraft.targets.trim() ? "disabled" : ""}>Publish</button></section>
        </div>
        <div class="memory-review-section"><div class="memory-results-heading"><strong>Conflict review</strong><small>${conflicts.length} pending</small></div>${conflicts.map((conflict) => `<article class="memory-candidate-row"><div><div class="memory-record-meta"><span class="badge warn">${escapeHtml(conflict.kind)}</span><small>${escapeHtml(conflict.target_memory_id)}</small></div><p><strong>Current:</strong> ${escapeHtml(conflict.current_content)}</p><p><strong>Proposed:</strong> ${escapeHtml(conflict.proposed_deleted ? "Delete this Memory" : conflict.proposed_content)}</p></div><div class="memory-record-actions"><button class="secondary" data-action="resolve-memory-conflict" data-conflict-id="${escapeHtml(conflict.conflict_id)}" data-resolution="keep_current">Keep current</button><button class="primary" data-action="resolve-memory-conflict" data-conflict-id="${escapeHtml(conflict.conflict_id)}" data-resolution="accept_proposed">Accept</button></div></article>`).join("") || '<p class="muted">No shared or external update needs review.</p>'}</div>
        <div class="memory-review-section"><div class="memory-results-heading"><strong>External sources</strong><small>${externalSources.length}</small></div>${externalSources.map((source) => `<article class="memory-context-row"><div><span><strong>${escapeHtml(source.name)}</strong><small>${escapeHtml(`${source.provider} / ${source.status} / cursor ${source.last_cursor || "-"}`)}</small></span>${source.provider === "mcp" ? `<button class="secondary" data-action="sync-memory-source" data-source-id="${escapeHtml(source.source_id)}" ${state.memory.rebuilding ? "disabled" : ""}>Sync</button>` : '<span class="badge neutral">Push API</span>'}</div>${source.last_error ? `<p class="muted">${escapeHtml(source.last_error)}</p>` : ""}</article>`).join("") || '<p class="muted">No external source configured.</p>'}<div class="memory-collaboration-grid"><label><span>Name</span><input data-field="memory.external.name" value="${escapeHtml(state.memory.externalDraft.name)}" /></label><label><span>Provider</span><select data-field="memory.external.provider"><option value="push" ${state.memory.externalDraft.provider === "push" ? "selected" : ""}>Push API</option><option value="mcp" ${state.memory.externalDraft.provider === "mcp" ? "selected" : ""}>MCP</option></select></label>${state.memory.externalDraft.provider === "mcp" ? `<label><span>MCP server</span><select data-field="memory.external.serverId"><option value="">Select</option>${state.mcpServers.filter((item) => item.enabled).map((item) => `<option value="${escapeHtml(item.server_id)}" ${state.memory.externalDraft.serverId === item.server_id ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</select></label><label><span>Tool name</span><input data-field="memory.external.toolName" value="${escapeHtml(state.memory.externalDraft.toolName)}" /></label><label class="memory-settings-wide"><span>Tool arguments JSON</span><textarea rows="3" data-field="memory.external.argumentsText">${escapeHtml(state.memory.externalDraft.argumentsText)}</textarea></label>` : ""}<label><span>Auto-share collection</span><select data-field="memory.external.collectionId"><option value="">None</option>${ownedCollections.map((item) => `<option value="${escapeHtml(item.collection_id)}" ${state.memory.externalDraft.collectionId === item.collection_id ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</select></label><button class="primary" data-action="create-memory-source" ${!state.memory.externalDraft.name.trim() || state.memory.externalDraft.provider === "mcp" && (!state.memory.externalDraft.serverId || !state.memory.externalDraft.toolName.trim()) ? "disabled" : ""}>Create source</button></div></div>
      </details>
      <details class="memory-advanced-section memory-diagnostics" ${memoryDisclosure(state, "diagnostics")}>
        <summary>Diagnostics and history</summary>
      <div class="memory-status-table" aria-label="Memory activation effectiveness">
        <div><span>Turn contexts</span><strong>${escapeHtml(String(effectiveness?.turn_contexts || 0))}</strong></div>
        <div><span>Accepted recommendations</span><strong>${escapeHtml(String(effectiveness?.accepted_recommendations || 0))}</strong></div>
        <div><span>Acceptance rate</span><strong>${escapeHtml(`${Math.round(Number(effectiveness?.acceptance_rate || 0) * 100)}%`)}</strong></div>
        <div><span>Stale Task overlays</span><strong>${escapeHtml(String(effectiveness?.stale_overlays || 0))}</strong></div>
      </div>
      <p class="memory-correlation-note">${escapeHtml(effectiveness?.correlation_note || "Memory usage metrics report correlation only, not causation.")} ${escapeHtml(`${effectiveness?.evaluated_tasks_with_memory || 0}/${effectiveness?.evaluated_tasks || 0} evaluated Tasks have Memory context evidence.`)}</p>
      <section class="memory-review-section" data-testid="memory-funnel">
        <div class="memory-results-heading"><strong>Memory funnel</strong><small>${funnels.length} reviewed turn${funnels.length === 1 ? "" : "s"}</small></div>
        ${funnels.map((funnel) => `<article class="memory-context-row" data-testid="memory-funnel-review"><div><span><strong>${escapeHtml(funnel.review?.trigger || "conversation_turn")}</strong><small>${escapeHtml(funnel.review?.reviewed_at || "")}</small></span></div><p>Eligible: ${escapeHtml(funnel.eligible)} | Extraction: ${escapeHtml(funnel.extraction)} | Candidate: ${escapeHtml(String(funnel.candidate?.proposed || 0))} | Review: ${escapeHtml(funnel.review_stage)} | Commit: ${escapeHtml(funnel.commit?.status)} | Recall: ${escapeHtml(funnel.recall?.status)} | <span data-testid="memory-funnel-usage">User selection: ${escapeHtml(funnel.user_selection)}</span></p>${funnel.terminal_reason ? `<small>${escapeHtml(funnel.terminal_reason)}</small>` : ""}</article>`).join("") || '<p class="muted">No Memory review has run for this Task.</p>'}
      </section>
      <div class="memory-status-table">
        <div><span>Canonical journal</span><strong>${escapeHtml(String(retrieval?.journal_records || 0))}</strong></div>
        <div><span>Indexed</span><strong>${escapeHtml(String(retrieval?.indexed_records || 0))}</strong></div>
        <div><span>Queries / failures</span><strong>${escapeHtml(`${observability?.retrieval_queries || 0} / ${observability?.retrieval_failures || 0}`)}</strong></div>
        <div><span>Last latency</span><strong>${escapeHtml(observability?.retrieval_last_latency_ms == null ? "-" : `${observability.retrieval_last_latency_ms} ms`)}</strong></div>
      </div>
      <div class="memory-intelligence-status" aria-label="Memory Intelligence status">
        <div><span>Extraction</span><strong>${escapeHtml(settings?.intelligence?.extraction_mode || "deterministic")}</strong><small>${escapeHtml(`${observability?.model_extraction_successes || 0} success / ${observability?.model_extraction_fallbacks || 0} fallback`)}</small></div>
        ${observability?.review_queue ? `<div><span>Background Memory</span><strong>${observability.review_queue.pending} waiting / ${observability.review_queue.running} running</strong><small>${observability.review_queue.retrying} retrying / ${observability.review_queue.failed} failed</small>${observability.review_queue.next_retry_at ? `<small>Next retry: ${escapeHtml(formatWorkspaceTimestamp(observability.review_queue.next_retry_at))}</small>` : ""}${observability.review_queue.last_success_at ? `<small>Last completed: ${escapeHtml(formatWorkspaceTimestamp(observability.review_queue.last_success_at))}</small>` : ""}</div>` : ""}
        <div><span>Automatic recall</span><strong>${escapeHtml(String(observability?.automatic_recall_hits || 0))} hits</strong><small>${escapeHtml(`${observability?.automatic_recall_cache_hits || 0} cache hits / ${observability?.automatic_recall_cache_misses || 0} misses / ${observability?.automatic_recall_last_latency_ms ?? "-"} ms`)}</small></div>
        <div><span>Intent model</span><strong>${settings?.intelligence?.intent_model_enabled ? "Enabled" : "Deterministic"}</strong><small>${escapeHtml(`${observability?.intent_model_successes || 0} success / ${observability?.intent_model_fallbacks || 0} fallback`)}</small></div>
        <div><span>Quality benchmark</span><strong>${escapeHtml(intelligenceEvaluation ? `${Math.round(Number(intelligenceEvaluation.accuracy || 0) * 100)}%` : "-")}</strong><small>${escapeHtml(intelligenceEvaluation ? `${intelligenceEvaluation.passed}/${intelligenceEvaluation.total} intents / ${intelligenceEvaluation.memory_operations?.passed || 0}/${intelligenceEvaluation.memory_operations?.total || 0} operations` : "Not evaluated")}</small></div>
      </div>
      <div class="memory-status-table">
        <div><span>Private storage</span><strong>AES-256-GCM</strong></div>
        <div><span>Private migrations</span><strong>${escapeHtml(String((observability?.private_memory_migrations || 0) + (observability?.private_candidate_migrations || 0)))}</strong></div>
        <div><span>Maintenance sweeps</span><strong>${escapeHtml(String(observability?.maintenance_sweeps || 0))}</strong></div>
        <div><span>Workspace failures</span><strong>${escapeHtml(String(observability?.maintenance_workspace_failures || 0))}</strong></div>
      </div>
      <details class="memory-advanced-section">
        <summary>Applied Memory history (${contexts.length})</summary>
        <div class="memory-context-list">${contexts.map((context) => `<article class="memory-context-row"><div><strong>${escapeHtml(context.context_id)}</strong><small>${escapeHtml(`${formatWorkspaceTimestamp(context.created_at)} / ${context.model || "unknown model"} / ${context.entries?.length || 0} entries`)}</small></div><details><summary>Inspect exact context</summary>${(context.entries || []).map((entry) => `<p><span class="badge neutral">${escapeHtml(entry.source)}</span> ${escapeHtml(`${entry.memory_id} v${entry.memory_version}`)} - ${escapeHtml(entry.content)}</p>`).join("") || '<p class="muted">No Memory entries.</p>'}</details></article>`).join("") || '<p class="muted">No provider turn has frozen a Memory context yet.</p>'}</div>
      </details>
      <details class="memory-advanced-section">
        <summary>Task overlays (${overlays.filter((item) => ["queued", "active", "stale"].includes(item.status)).length})</summary>
        <div class="memory-context-list">${overlays.filter((item) => ["queued", "active", "stale"].includes(item.status)).map((overlay) => `<article class="memory-context-row"><div><span><strong>${escapeHtml(`${overlay.entry.kind} memory`)}</strong><small>${escapeHtml(`${overlay.mode} / v${overlay.memory_version}`)}</small></span><span><span class="badge ${overlay.status === "stale" ? "warn" : "success"}">${escapeHtml(overlay.status)}</span> <button class="secondary" data-action="remove-memory-overlay" data-overlay-id="${escapeHtml(overlay.overlay_id)}" data-recommendation-id="">Remove</button></span></div><p>${escapeHtml(overlay.entry.content)}</p></article>`).join("") || '<p class="muted">No queued, active, or stale Task Memory overlays.</p>'}</div>
      </details>
      <div class="memory-provider-row">
        <span><strong>Embedding</strong><small>${escapeHtml(`${embedding?.provider_id || "disabled"}${embedding?.model ? ` / ${embedding.model}` : ""}`)}</small></span>
        <span class="badge ${embedding?.state === "ready" ? "success" : embedding?.state === "degraded" ? "warn" : "neutral"}">${escapeHtml(embedding?.state || "disabled")}</span>
        <span><strong>Knowledge graph</strong><small>${escapeHtml(knowledge?.provider_id || "disabled")}</small></span>
        <span class="badge ${knowledge?.state === "ready" ? "success" : knowledge?.state === "unavailable" || knowledge?.state === "degraded" ? "warn" : "neutral"}">${escapeHtml(knowledge?.state || "disabled")}</span>
      </div>
      <div class="memory-actions-row">
        <button class="secondary" data-action="rebuild-memory-index" ${state.memory.rebuilding ? "disabled" : ""}>${state.memory.rebuilding ? "Rebuilding..." : "Rebuild index"}</button>
        ${knowledge?.provider_id === "mempalace" && !knowledge?.read_only ? `<button class="secondary" data-action="rebuild-memory-knowledge" ${state.memory.rebuilding ? "disabled" : ""}>Sync knowledge graph</button>` : ""}
        <button class="secondary" data-action="run-memory-maintenance" ${state.memory.rebuilding ? "disabled" : ""}>Run maintenance</button>
        <button class="secondary" data-action="run-memory-maintenance-sweep" ${state.memory.rebuilding ? "disabled" : ""}>Maintain all Workspaces</button>
        <small>${maintenanceSweep ? `${escapeHtml(String(maintenanceSweep.maintained_workspaces || 0))} maintained / ${escapeHtml(String(maintenanceSweep.failed_workspaces?.length || 0))} failed` : maintenance ? `Last maintenance ${escapeHtml(formatWorkspaceTimestamp(maintenance.completed_at))}` : "Maintenance has not run yet"}</small>
      </div>
      </details>
      <details class="memory-advanced-section" ${memoryDisclosure(state, "security")}>
        <summary>Security, backup, and retention</summary>
        <div class="memory-status-table">
          <div><span>Active data key</span><strong>${escapeHtml(operations?.key?.active_key_id?.slice(-12) || "-")}</strong></div>
          <div><span>Key created</span><strong>${escapeHtml(operations?.key?.active_key_created_at ? formatWorkspaceTimestamp(operations.key.active_key_created_at) : "-")}</strong></div>
          <div><span>Integrity</span><strong>${escapeHtml(integrity?.status || "Not scanned")}</strong></div>
          <div><span>Encrypted backups</span><strong>${escapeHtml(String(operations?.backups?.length || 0))}</strong></div>
        </div>
        <div class="memory-actions-row">
          <button class="secondary" data-action="rotate-memory-key" ${state.memory.rebuilding ? "disabled" : ""}>Rotate key</button>
          <button class="secondary" data-action="scan-memory-integrity" ${state.memory.rebuilding ? "disabled" : ""}>Scan integrity</button>
          <button class="secondary" data-action="run-memory-retention" ${state.memory.rebuilding ? "disabled" : ""}>Apply retention</button>
        </div>
        <div class="memory-backup-controls">
          <label><span>Backup passphrase</span><input type="password" data-field="memory.backupPassphrase" value="${escapeHtml(state.memory.backupPassphrase)}" autocomplete="new-password" placeholder="At least 12 characters" /></label>
          <button class="primary" data-action="create-memory-backup" ${state.memory.rebuilding || state.memory.backupPassphrase.length < 12 ? "disabled" : ""}>Create encrypted backup</button>
        </div>
        <div class="memory-context-list">
          ${(operations?.backups || []).map((backup) => `<article class="memory-context-row"><div><span><strong>${escapeHtml(backup.backup_id)}</strong><small>${escapeHtml(`${backup.record_count} records / ${formatWorkspaceTimestamp(backup.created_at)}`)}</small></span><span><button class="secondary" data-action="verify-memory-backup" data-backup-id="${escapeHtml(backup.backup_id)}">Verify</button> <button class="secondary" data-action="restore-memory-backup" data-backup-id="${escapeHtml(backup.backup_id)}">Restore</button></span></div></article>`).join("") || '<p class="muted">No encrypted backup has been created.</p>'}
        </div>
        ${state.memory.operationResult ? `<p class="muted">${escapeHtml(state.memory.operationResult.purge_id ? `${state.memory.operationResult.removed_records} records purged` : state.memory.operationResult.verified_digest ? "Backup manifest verified" : state.memory.operationResult.report_id ? `${state.memory.operationResult.checked_records} records checked` : "Operation completed")}</p>` : ""}
      </details>
      <details class="memory-advanced-section" ${memoryDisclosure(state, "retrieval")}>
        <summary>Retrieval diagnostics</summary>
        <div class="memory-search-row">
          <input data-field="memory.query" data-memory-search="index" value="${escapeHtml(state.memory.query)}" placeholder="Run hybrid retrieval" autocomplete="off" />
          <button class="secondary" type="button" data-action="search-memory" ${state.memoryLoading || !state.memory.query.trim() ? "disabled" : ""}>Search index</button>
        </div>
        <div class="memory-results" aria-live="polite">
        ${result ? `<div class="memory-results-heading"><strong>${escapeHtml(String(result.count || 0))} results</strong><small>${escapeHtml(result.retrieval || "")}${result.embedding_fallback ? " / embedding fallback" : ""}</small></div>` : ""}
        ${hits.map((hit) => {
          const memory = hit.memory || {};
          const evidence = hit.evidence || {};
          return `<article class="memory-result-row"><div><strong>${escapeHtml(memory.kind || "memory")}</strong><p>${escapeHtml(memory.content || "")}</p><small>${escapeHtml(`${memory.scope_kind || "workspace"}:${memory.scope_id || ""} / v${memory.version || 1}`)}</small></div><div class="memory-result-score"><strong>${escapeHtml(Number(evidence.fused_score || 0).toFixed(4))}</strong><small>${escapeHtml((evidence.matched_by || []).join(" + "))}</small></div></article>`;
        }).join("") || (result ? '<p class="muted">No visible memories matched.</p>' : "")}
        </div>
      </details>
      ${settings ? `<details class="memory-advanced-section" ${memoryDisclosure(state, "preferences")}>
        <summary>Memory preferences</summary>
        ${settings.enabled === false ? '<p class="muted">Preferences are paused while Memory is off. Saving them will not turn Memory on.</p>' : ""}
        <p class="muted memory-preferences-status" role="status">${state.memory.settingsDraft ? "You have unsaved changes." : "Changes below apply after you save."}</p>
        <fieldset class="memory-settings-grid" aria-label="Memory preferences" ${state.memory.saving || state.security.identity && !state.security.identity.permissions?.includes("memory.write") ? "disabled" : ""}>
          <label><span>Background review</span><input type="checkbox" data-field="memory.settings.backgroundEnabled" ${preferences.background_review.enabled ? "checked" : ""} /></label>
          <label><span>Automatic recall</span><input type="checkbox" data-field="memory.settings.recallEnabled" ${preferences.automatic_recall.enabled ? "checked" : ""} /></label>
          <label><span>Extraction mode</span><select data-field="memory.settings.extractionMode"><option value="deterministic" ${preferences.intelligence.extraction_mode === "deterministic" ? "selected" : ""}>Deterministic</option><option value="hybrid" ${preferences.intelligence.extraction_mode === "hybrid" ? "selected" : ""}>Hybrid model review</option></select></label>
          <label><span>Model intent routing</span><input type="checkbox" data-field="memory.settings.intentModelEnabled" ${preferences.intelligence.intent_model_enabled ? "checked" : ""} /></label>
          <label><span>Intelligence connection</span><select data-field="memory.settings.intelligenceConnectionId"><option value="">Use Conversation Provider</option>${state.providerConnections.filter((connection) => connection.status === "active" && connection.verification?.status === "verified" && connection.base_url).map((connection) => `<option value="${escapeHtml(connection.connection_id)}" ${preferences.intelligence.provider_connection_id === connection.connection_id ? "selected" : ""}>${escapeHtml(connection.name)}</option>`).join("")}</select></label>
          <label><span>Intelligence model</span><input data-field="memory.settings.intelligenceModel" value="${escapeHtml(preferences.intelligence.model || "")}" placeholder="Provider default model" /></label>
          <label><span>Turn character limit</span><input type="number" min="1000" max="100000" step="1000" data-field="memory.settings.maxTurnCharacters" value="${escapeHtml(String(preferences.intelligence.max_turn_characters))}" /></label>
          <label><span>Minimum confidence</span><input type="number" min="0.5" max="1" step="0.01" data-field="memory.settings.minConfidence" value="${escapeHtml(String(preferences.intelligence.min_confidence))}" /></label>
          <label><span>Model timeout (ms)</span><input type="number" min="1000" max="180000" step="1000" data-field="memory.settings.modelTimeout" value="${escapeHtml(String(preferences.intelligence.model_timeout_ms))}" /></label>
          <label><span>Review minimum characters</span><input type="number" min="1" max="10000" data-field="memory.settings.minReviewCharacters" value="${escapeHtml(String(preferences.background_review.min_user_characters))}" /></label>
          <label><span>Review candidate limit</span><input type="number" min="1" max="20" data-field="memory.settings.maxReviewCandidates" value="${escapeHtml(String(preferences.background_review.max_candidates_per_review))}" /></label>
          <label><span>Recall result limit</span><input type="number" min="1" max="20" data-field="memory.settings.recallMaxResults" value="${escapeHtml(String(preferences.automatic_recall.max_results))}" /></label>
          <label><span>Recall character budget</span><input type="number" min="500" max="20000" step="500" data-field="memory.settings.recallCharacterBudget" value="${escapeHtml(String(preferences.automatic_recall.character_budget))}" /></label>
          <label><span>Recall cache TTL (seconds)</span><input type="number" min="0" max="3600" step="5" data-field="memory.settings.recallCacheTtl" value="${escapeHtml(String(preferences.automatic_recall.cache_ttl_seconds ?? 60))}" /></label>
          <label><span>Project memory</span><input type="checkbox" data-field="memory.settings.projectEnabled" ${preferences.scope_policy.project_memory_enabled ? "checked" : ""} /></label>
          <label><span>Agent memory</span><input type="checkbox" data-field="memory.settings.agentEnabled" ${preferences.scope_policy.agent_memory_enabled ? "checked" : ""} /></label>
          <label><span>Resolved candidate retention</span><input type="number" min="1" max="3650" data-field="memory.settings.retentionDays" value="${escapeHtml(String(preferences.retention.resolved_candidate_days))}" /></label>
          <label><span>Journal record limit</span><input type="number" min="100" max="1000000" data-field="memory.settings.journalLimit" value="${escapeHtml(String(preferences.retention.journal_max_records))}" /></label>
          <label><span>Deleted Memory days</span><input type="number" min="1" max="3650" data-field="memory.settings.deletedRetentionDays" value="${escapeHtml(String(preferences.retention.soft_deleted_memory_days))}" /></label>
          <label><span>Expired Memory days</span><input type="number" min="1" max="3650" data-field="memory.settings.expiredRetentionDays" value="${escapeHtml(String(preferences.retention.expired_memory_days))}" /></label>
          <label><span>Turn context days</span><input type="number" min="1" max="3650" data-field="memory.settings.contextRetentionDays" value="${escapeHtml(String(preferences.retention.turn_context_days))}" /></label>
          <label><span>Feedback days</span><input type="number" min="1" max="3650" data-field="memory.settings.feedbackRetentionDays" value="${escapeHtml(String(preferences.retention.feedback_days))}" /></label>
          <label><span>Backup days</span><input type="number" min="1" max="3650" data-field="memory.settings.backupRetentionDays" value="${escapeHtml(String(preferences.retention.backup_days))}" /></label>
          <label><span>Embedding provider</span><select data-field="memory.settings.embeddingProvider"><option value="disabled" ${preferences.embedding.provider === "disabled" ? "selected" : ""}>Disabled</option><option value="openai-compatible" ${preferences.embedding.provider === "openai-compatible" ? "selected" : ""}>OpenAI compatible</option></select></label>
          <label><span>Provider connection</span><select data-field="memory.settings.connectionId"><option value="">Select connection</option>${state.providerConnections.filter((connection) => connection.status === "active").map((connection) => `<option value="${escapeHtml(connection.connection_id)}" ${preferences.embedding.provider_connection_id === connection.connection_id ? "selected" : ""}>${escapeHtml(connection.name)}</option>`).join("")}</select></label>
          <label><span>Embedding model</span><input data-field="memory.settings.embeddingModel" value="${escapeHtml(preferences.embedding.model || "")}" placeholder="text-embedding-3-small" /></label>
          <label><span>Knowledge graph</span><select data-field="memory.settings.knowledgeProvider"><option value="disabled" ${preferences.knowledge_graph.provider === "disabled" ? "selected" : ""}>Disabled</option><option value="mempalace" ${preferences.knowledge_graph.provider === "mempalace" ? "selected" : ""}>MemPalace</option></select></label>
          <label class="memory-settings-wide"><span>MemPalace path</span><input data-field="memory.settings.palacePath" value="${escapeHtml(preferences.knowledge_graph.palace_path || "")}" /></label>
        </fieldset>
        <div class="memory-actions-row"><button class="primary" data-action="save-memory-settings" ${state.memory.saving || state.security.identity && !state.security.identity.permissions?.includes("memory.write") ? "disabled" : ""}>${state.memory.saving ? "Saving..." : "Save settings"}</button><button class="secondary" data-action="discard-memory-settings" ${state.memory.saving ? "disabled" : ""}>Discard changes</button></div>
      </details>` : ""}
      <details class="memory-advanced-section" ${memoryDisclosure(state, "import")}>
        <summary>Import memory</summary>
        <textarea data-field="memory.importText" rows="6" placeholder="Paste a JSON bundle or JSONL">${escapeHtml(state.memory.importText)}</textarea>
        <div class="memory-filter-row"><select data-field="memory.importStrategy">${["skip", "merge", "replace"].map((value) => `<option value="${value}" ${state.memory.importStrategy === value ? "selected" : ""}>${value}</option>`).join("")}</select><label class="memory-inline-check"><input type="checkbox" data-field="memory.importDryRun" ${state.memory.importDryRun ? "checked" : ""} /><span>Dry run</span></label><button class="primary" data-action="import-memory" ${!state.memory.importText.trim() || state.memory.saving ? "disabled" : ""}>Import</button></div>
        ${state.memory.importResult ? `<p class="muted">${escapeHtml(`${state.memory.importResult.created} create, ${state.memory.importResult.updated} update, ${state.memory.importResult.skipped} skip, ${state.memory.importResult.rejected} reject`)}</p>` : ""}
      </details>
  ` : "";
  return `
    <section class="product-surface memory-workspace memory-page-surface">
      ${renderMemoryControl({ state, escapeHtml, showManagementLink: false, compact: true })}
      ${state.memory.partialError ? `<div class="alert warn" role="status">${escapeHtml(state.memory.partialError)}</div>` : ""}
      <div class="memory-browser-toolbar" role="search" aria-label="Search memories">
        <div class="memory-browser-search">
          <input data-field="memory.query" value="${escapeHtml(state.memory.query)}" placeholder="Search saved memories" aria-label="Search saved memories" autocomplete="off" />
          <button class="primary" type="button" data-action="filter-memory" ${state.memoryLoading ? "disabled" : ""}>${state.memoryLoading ? "Loading..." : "Search"}</button>
        </div>
        <div class="memory-browser-filters">
          <select data-field="memory.statusFilter" aria-label="Memory status">
            ${Object.entries({ active: "Saved", deleted: "Deleted", expired: "Expired", superseded: "Replaced", all: "All memories" }).map(([value, label]) => `<option value="${value}" ${state.memory.statusFilter === value ? "selected" : ""}>${label}</option>`).join("")}
          </select>
          <details class="memory-filter-menu"><summary>Filters</summary><div class="memory-filter-popover">
            <strong>Filter memories</strong>
            <select data-field="memory.scopeFilter" aria-label="Memory scope">${Object.entries({ all: "All scopes", user: "Personal", workspace: "Workspace", project: "Project", agent: "Agent" }).map(([value, label]) => `<option value="${value}" ${state.memory.scopeFilter === value ? "selected" : ""}>${label}</option>`).join("")}</select>
            <select data-field="memory.kindFilter" aria-label="Memory kind">${Object.entries({ all: "All types", preference: "Preferences", fact: "Facts", convention: "Conventions", decision: "Decisions", lesson: "Lessons", feedback: "Feedback", reference: "References" }).map(([value, label]) => `<option value="${value}" ${state.memory.kindFilter === value ? "selected" : ""}>${label}</option>`).join("")}</select>
            <button class="secondary" data-action="export-memory" data-format="json">Export JSON</button><button class="secondary" data-action="export-memory" data-format="jsonl">Export JSONL</button>
          </div></details>
          <button class="secondary memory-settings-trigger" type="button" data-action="open-memory-settings" aria-haspopup="dialog">Settings</button>
        </div>
      </div>
      ${settings?.enabled !== false && state.memory.onboarding?.status === "in_progress" ? renderMemoryOnboarding() : ""}
      ${candidates.length ? `<button class="memory-review-notice" data-action="open-memory-settings">Review ${candidates.length} suggested memories</button>` : ""}
      <div class="saved-memory-section" aria-live="polite">
        <div class="saved-memory-heading"><h3>${({ deleted: "Deleted memories", expired: "Expired memories", superseded: "Replaced memories", all: "All memories" })[state.memory.statusFilter] || "Saved memories"} <span>${loading ? "…" : state.memory.total ?? records.length}</span></h3>${state.memory.statusFilter === "deleted" ? "<p>Deleted memories can be restored.</p>" : ""}</div>
        <div class="saved-memory-list">
        ${coreUnavailable && !records.length ? '<div class="product-empty"><strong>Memory data is unavailable</strong><span>Refresh to try again.</span></div>' : records.map(memory => renderMemoryRecordRow({ memory, state, escapeHtml, formatWorkspaceTimestamp })).join("") || (loading ? '<p class="memory-list-loading" role="status">Loading memories…</p>' : `<div class="product-empty"><strong>${state.memory.query?.trim() ? "No matching memories" : "Nothing saved here yet"}</strong><span>${state.memory.query?.trim() ? "Try another word or change your filters." : "Useful preferences and facts will appear here after your chats."}</span></div>`)}
        </div>
      </div>
      ${(state.memory.pageOffset || 0) > 0 || state.memory.hasMore ? `<nav class="memory-filter-row" aria-label="Memory pages"><span>${records.length ? (state.memory.pageOffset || 0) + 1 : 0}–${(state.memory.pageOffset || 0) + records.length} of ${state.memory.total}</span><button class="secondary" data-action="memory-page" data-offset="${Math.max(0, (state.memory.pageOffset || 0) - (state.memory.pageLimit || 100))}" ${loading || !state.memory.pageOffset ? "disabled" : ""}>Previous</button><button class="secondary" data-action="memory-page" data-offset="${state.memory.nextOffset ?? 0}" ${loading || !state.memory.hasMore ? "disabled" : ""}>Next</button></nav>` : ""}
      ${state.memory.panel === "settings" ? renderMemoryManagementPanel({ state, escapeHtml, title: "Memory settings", panelKey: "settings", body: settingsBody }) : ""}
      ${renderMemoryRecordPanel({ state, escapeHtml, formatWorkspaceTimestamp })}
    </section>
  `;
}


export function renderTaskMemorySuggestions({ state, escapeHtml, activeOverlayForRecommendation, recommendationStateLabel }) {
  if (state.memory.settings?.enabled === false) return `<details class="task-memory-disclosure"><summary>Memory · Off</summary><p>Memory is off for this Workspace.</p><button class="secondary" type="button" data-action="switch-nav" data-nav="settings">Memory settings</button></details>`;
  const recommendations = Array.isArray(state.memory.recommendations?.recommendations)
    ? state.memory.recommendations.recommendations.filter((item) => item.application_state === "available").slice(0, 2)
    : [];
  const cards = recommendations.map((item) => {
    const overlay = activeOverlayForRecommendation(item);
    return `
    <article class="task-memory-recommendation" data-recommendation-id="${escapeHtml(item.recommendation_id)}">
      <div><span class="badge neutral">Memory</span><strong>${escapeHtml(item.summary)}</strong><small>${escapeHtml(item.reason)}</small></div>
      <div class="task-memory-actions">
        <span class="badge ${item.application_state === "available" ? "neutral" : "success"}">${escapeHtml(recommendationStateLabel(item))}</span>
        ${item.application_state === "available" ? `<button class="primary" data-action="memory-recommendation-action" data-memory-action="use_next_turn" data-recommendation-id="${escapeHtml(item.recommendation_id)}">Use next reply</button><button class="icon-button" data-action="memory-recommendation-action" data-memory-action="keep_for_session" data-recommendation-id="${escapeHtml(item.recommendation_id)}" title="Keep for this Task" aria-label="Keep for this Task">+</button><button class="icon-button" data-action="memory-recommendation-action" data-memory-action="dismiss_for_session" data-recommendation-id="${escapeHtml(item.recommendation_id)}" title="Dismiss for this Task" aria-label="Dismiss for this Task">&#10005;</button>` : overlay ? `<button class="icon-button" data-action="remove-memory-overlay" data-overlay-id="${escapeHtml(overlay.overlay_id)}" data-recommendation-id="${escapeHtml(item.recommendation_id)}" title="Remove from this Task" aria-label="Remove from this Task">&#10005;</button>` : ""}
      </div>
    </article>`;
  }).join("");
  return `<details class="task-memory-disclosure"><summary>Memory</summary><div>${cards || '<p class="muted">Manage saved preferences and facts.</p>'}<button class="secondary" type="button" data-action="switch-nav" data-nav="memory">Manage memory</button></div></details>`;
}

function memoryDisclosure(state, key, escapeHtml = String) {
  return `data-memory-disclosure="${escapeHtml(key)}" ${state.memory.disclosures?.[key] ? "open" : ""}`;
}

function renderMemoryMcpConnection(connection, escapeHtml, state) {
  if (!connection) return "";
  return `<details class="memory-advanced-section" ${memoryDisclosure(state, "mcp")}><summary>Connect Memory via MCP</summary><p>Use this configuration in an MCP client to manage the same saved memories. ${connection.mcpServers?.["my-mate-memory"]?.env?.MY_MATE_MEMORY_LOCAL_DEVELOPMENT === "1" ? "This local Desktop connection is ready to use on this computer." : "Replace the token placeholder with your Gateway identity token."} Search, edit, forget, restore and preview cleanup are also available directly in My Mate chats.</p><pre>${escapeHtml(JSON.stringify(connection, null, 2))}</pre><p>Cleanup soft-deletes compatible duplicates or expired records and requires the preview plan token. Deleted records can be restored here.</p></details>`;
}
