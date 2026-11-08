const kinds = { preference: "Preference", fact: "Fact", convention: "Convention", decision: "Decision", lesson: "Lesson", feedback: "Feedback", reference: "Reference" };
const scopes = { user: "Personal", workspace: "Workspace", project: "Project", agent: "Agent" };

export function renderMemoryRecordRow({ memory, state, escapeHtml, formatWorkspaceTimestamp }) {
  return `<article class="memory-list-row"><button type="button" class="memory-record-open" data-action="open-memory-record" data-memory-id="${escapeHtml(memory.memory_id)}" aria-haspopup="dialog" ${state.memoryLoading ? "disabled" : ""}>
    <span class="memory-record-summary"><strong>${escapeHtml(memory.content)}</strong><small>${escapeHtml(`${kinds[memory.kind] || "Memory"} · ${scopes[memory.scope_kind] || ""}`)}</small></span>
    <time>${memory.updated_at ? escapeHtml(formatWorkspaceTimestamp(memory.updated_at)) : ""}</time><span class="memory-row-chevron" aria-hidden="true">›</span>
  </button></article>`;
}

export function renderMemoryManagementPanel({ state, escapeHtml, title, panelKey, body, footer = "" }) {
  return `<div class="memory-panel-backdrop"><section class="memory-management-panel" role="dialog" aria-modal="true" aria-labelledby="memory-panel-title" data-memory-panel-key="${escapeHtml(panelKey)}">
    <header class="memory-panel-header"><div><small>Memory management</small><h3 id="memory-panel-title">${escapeHtml(title)}</h3></div><button class="icon-button" type="button" data-action="close-memory-panel" aria-label="Close Memory panel" ${state.memory.saving ? "disabled" : ""}>×</button></header>
    ${state.error ? `<p class="memory-panel-error alert warn" role="alert">${escapeHtml(state.error)}</p>` : ""}
    <div class="memory-panel-body">${body}</div>
    ${footer ? `<footer class="memory-panel-footer">${footer}</footer>` : ""}
  </section></div>`;
}

export function renderMemoryRecordPanel({ state, escapeHtml, formatWorkspaceTimestamp }) {
  if (state.memory.panel !== "record") return "";
  const selected = state.memory.selectedRecord;
  const current = state.memory.records.find(item => item.memory_id === selected?.memory_id);
  const memory = current && (!selected || current.version >= selected.version) ? current : selected;
  if (!memory) return "";
  const editing = state.memory.editingId === memory.memory_id;
  const canWrite = !state.security.identity || state.security.identity.permissions?.includes("memory.write");
  const disabled = !canWrite || state.memory.saving ? "disabled" : "";
  const references = memory.source?.references?.length ? memory.source.references : memory.source?.session_id
    ? [{ session_id: memory.source.session_id, title: null, observed_at: memory.created_at }] : [];
  const conflict = editing && state.memory.editVersion && state.memory.editVersion !== memory.version;
  const body = `<div class="memory-panel-meta"><span>${escapeHtml(scopes[memory.scope_kind] || "Memory")}</span><span>${escapeHtml(kinds[memory.kind] || "Memory")}</span>${memory.status !== "active" ? `<span>${escapeHtml(({ deleted: "Deleted", expired: "Expired", superseded: "Replaced" })[memory.status] || memory.status)}</span>` : ""}</div>
    <section class="memory-panel-section"><h4>Remembered content</h4>
      ${editing ? `<textarea class="memory-panel-editor" aria-label="Edit saved memory" data-field="memory.editContent" rows="7">${escapeHtml(state.memory.editContent)}</textarea>` : `<p class="memory-panel-content">${escapeHtml(memory.content)}</p>`}
      ${conflict ? `<p class="alert warn" role="status">Another change was saved while you were editing. Your draft is kept. Latest saved text: ${escapeHtml(memory.content)}</p><button class="secondary" data-action="rebase-memory-edit" data-memory-id="${escapeHtml(memory.memory_id)}">I reviewed the latest text; keep my draft</button>` : ""}
    </section>
    <dl class="memory-panel-dates"><div><dt>Updated</dt><dd>${escapeHtml(memory.updated_at ? formatWorkspaceTimestamp(memory.updated_at) : "Saved earlier")}</dd></div><div><dt>Saved</dt><dd>${escapeHtml(memory.created_at ? formatWorkspaceTimestamp(memory.created_at) : "Earlier")}</dd></div></dl>
    <section class="memory-panel-section"><h4>Source conversations <span>${references.length}${memory.source?.references_truncated ? "+" : ""}</span></h4>
      <ul class="memory-panel-sources">${references.map(reference => `<li><button type="button" data-action="open-memory-source" data-session-id="${escapeHtml(reference.session_id)}">${escapeHtml(reference.title || "Source conversation")}</button>${reference.observed_at ? `<time>${escapeHtml(formatWorkspaceTimestamp(reference.observed_at))}</time>` : ""}</li>`).join("") || "<li>No conversation source. This memory was added manually or imported.</li>"}</ul>
    </section>
    <details class="memory-panel-technical"><summary>Technical details</summary><p>${escapeHtml(`${memory.memory_id} · ${memory.scope_kind}:${memory.scope_id} · version ${memory.version}`)}</p>${memory.tags?.length ? `<p>${escapeHtml(memory.tags.join(" / "))}</p>` : ""}
      ${memory.status === "deleted" && (!state.security.identity || state.security.identity.permissions?.includes("memory.manage")) ? state.memory.purgeConfirmId === memory.memory_id ? `<p>Permanent deletion cannot be undone.</p><button class="secondary" data-action="cancel-memory-purge">Cancel</button><button class="secondary danger-action" data-action="confirm-memory-purge" data-memory-id="${escapeHtml(memory.memory_id)}" ${disabled}>Permanently purge</button>` : `<button class="secondary danger-action" data-action="prepare-memory-purge" data-memory-id="${escapeHtml(memory.memory_id)}" ${disabled}>Purge...</button>` : ""}
    </details>`;
  const footer = editing
    ? `<span>Changes apply after you save.</span><div><button class="secondary" data-action="cancel-memory-edit" ${state.memory.saving ? "disabled" : ""}>Cancel</button><button class="primary" data-action="save-memory-edit" data-memory-id="${escapeHtml(memory.memory_id)}" ${!canWrite || state.memory.saving || !state.memory.editContent.trim() ? "disabled" : ""}>${state.memory.saving ? "Saving…" : "Save changes"}</button></div>`
    : memory.status === "active" ? `<button class="memory-panel-delete" data-action="delete-memory" data-memory-id="${escapeHtml(memory.memory_id)}" ${disabled}>Delete memory</button><button class="primary" data-action="edit-memory" data-memory-id="${escapeHtml(memory.memory_id)}" ${disabled}>Edit memory</button>`
      : `<span>Restore this memory to use it in future chats.</span><button class="primary" data-action="restore-memory" data-memory-id="${escapeHtml(memory.memory_id)}" ${disabled}>Restore memory</button>`;
  return renderMemoryManagementPanel({ state, escapeHtml, title: "Memory details", panelKey: `record:${memory.memory_id}`, body, footer });
}
