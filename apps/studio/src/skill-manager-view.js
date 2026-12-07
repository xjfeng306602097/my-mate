function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderOpenStandardSkillBadge(item) {
  if (item?.source === "open_project") {
    return ' <span class="badge neutral skill-open-standard-badge" title="Discovered from project .agents / .claude open-standard skills">.agents / .claude</span>';
  }
  if (item?.source === "open_user") {
    return ' <span class="badge neutral skill-open-standard-badge" title="Discovered from user .agents / .claude open-standard skills">user .agents / .claude</span>';
  }
  return "";
}

export function renderSkillManagerView({
  state,
  remoteSkillCatalog,
  renderRemoteSkillCatalogPanel,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const editor = state.registryEditor.skill;
  const selectedId = editor.skillId;
  const packages = state.skillHost.packages || [];
  const invocations = state.skillHost.invocations || [];
  const skills = state.skills || [];
  const selectedPackage = packages.find((item) => item.skill_id === state.skillHost.selectedId) || null;
  const packageDetail = state.skillHost.detail?.status?.skill_id === selectedPackage?.skill_id ? state.skillHost.detail : null;
  const remoteCatalogHtml = typeof renderRemoteSkillCatalogPanel === "function"
    ? renderRemoteSkillCatalogPanel(state.skillHost.sources)
    : remoteSkillCatalog?.panel?.(state.skillHost.sources) || "";

  return `
    <div class="registry-manager-column">
      <section class="skill-host-manager">
        <div class="registry-manager-header">
          <div><h4>Executable Skill Host</h4><p>${packages.length} package(s) / ${invocations.length} invocation(s)</p></div>
          <div class="registry-manager-header-actions">
            <button class="secondary compact-button" data-action="open-procedure-skill" ${state.skillHost.loading ? "disabled" : ""}>Create procedure</button>
            <button class="mini-button" data-action="reload-skill-packages" ${state.skillHost.loading ? "disabled" : ""}>Reload</button>
          </div>
        </div>
        ${state.skillHost.procedureOpen ? `
          <section class="procedure-skill-editor" aria-labelledby="procedure-skill-title">
            <header class="procedure-skill-editor-header">
              <div>
                <h5 id="procedure-skill-title">${state.skillHost.procedureDraft.sourceSessionId ? "Save Task as a reusable procedure" : "Create a Procedure Skill"}</h5>
                <p>Capture one Agent's repeatable method. Workflows remain the place for multi-Agent routing, conditions, loops, and approvals.</p>
              </div>
              <button class="icon-button" type="button" data-action="close-procedure-skill" title="Close" aria-label="Close Procedure Skill editor">&times;</button>
            </header>
            ${state.skillHost.procedureError ? `<div class="alert danger inline-alert" role="alert">${escapeHtml(state.skillHost.procedureError)}</div>` : ""}
            <div class="procedure-skill-grid">
              <label>Name<input value="${escapeHtml(state.skillHost.procedureDraft.name)}" data-field="skillHost.procedure.name" placeholder="Release readiness check" /></label>
              <label>ID<input value="${escapeHtml(state.skillHost.procedureDraft.id)}" data-field="skillHost.procedure.id" placeholder="release-readiness-check" /></label>
              <label class="span-2">Description<textarea rows="2" data-field="skillHost.procedure.description" placeholder="When and why this procedure should be used.">${escapeHtml(state.skillHost.procedureDraft.description)}</textarea></label>
              <label class="span-2">Procedure instructions<textarea rows="9" data-field="skillHost.procedure.instructions" placeholder="Write the ordered method, guardrails, and validation steps.">${escapeHtml(state.skillHost.procedureDraft.instructions)}</textarea></label>
              <label>Required inputs<textarea rows="4" data-field="skillHost.procedure.inputsText" placeholder="One input per line">${escapeHtml(state.skillHost.procedureDraft.inputsText)}</textarea></label>
              <label>Expected outputs<textarea rows="4" data-field="skillHost.procedure.outputsText" placeholder="One output per line">${escapeHtml(state.skillHost.procedureDraft.outputsText)}</textarea></label>
              <label class="span-2">Activation phrases<input value="${escapeHtml(state.skillHost.procedureDraft.activationKeywords)}" data-field="skillHost.procedure.activationKeywords" placeholder="Comma-separated phrases users may say" /></label>
              <fieldset class="procedure-skill-activation span-2">
                <legend>Activation</legend>
                <label><input type="radio" name="procedure-activation" value="explicit_only" data-field="skillHost.procedure.activationPolicy" ${state.skillHost.procedureDraft.activationPolicy === "explicit_only" ? "checked" : ""} /> <span><strong>Explicit only</strong><small>Use only when the user or Agent selects this Skill.</small></span></label>
                <label><input type="radio" name="procedure-activation" value="advisory" data-field="skillHost.procedure.activationPolicy" ${state.skillHost.procedureDraft.activationPolicy === "advisory" ? "checked" : ""} /> <span><strong>Advisory</strong><small>Allow matching phrases to recommend this Skill.</small></span></label>
              </fieldset>
            </div>
            <footer class="procedure-skill-editor-footer">
              <span>${state.skillHost.procedureDraft.sourceSessionId ? "Source Task evidence is referenced for traceability." : "Creates a versioned, executable Skill package with no scripts or write permissions."}</span>
              <div>
                <button class="secondary" type="button" data-action="close-procedure-skill" ${state.skillHost.procedureSaving ? "disabled" : ""}>Cancel</button>
                <button class="primary" type="button" data-action="create-procedure-skill" ${state.skillHost.procedureSaving ? "disabled" : ""}>${state.skillHost.procedureSaving ? "Creating..." : "Create & enable"}</button>
              </div>
            </footer>
          </section>
        ` : ""}
        <div class="skill-policy-bar">
          <label><input type="checkbox" data-action="toggle-skill-auto-activation" ${state.skillHost.profile?.auto_activation !== false ? "checked" : ""} ${state.skillHost.loading ? "disabled" : ""} /> Auto-activate matching Core Skills</label>
          <span>${escapeHtml(state.skillHost.profile?.update_policy || "notify")} updates</span>
          <span>${state.skillHost.lockfile?.entries?.length || 0} locked</span>
          <span>${state.skillHost.observability?.evaluation_count || 0} evaluations</span>
        </div>
        <div class="skill-host-install">
          <label>Local package directory<input value="${escapeHtml(state.skillHost.sourcePath)}" data-field="skillHost.sourcePath" placeholder="C:\\path\\to\\skill-package" /></label>
          <button class="secondary" data-action="scan-skill-package" ${state.skillHost.loading ? "disabled" : ""}>Scan</button>
          <button class="secondary" data-action="install-skill-package" ${state.skillHost.loading ? "disabled" : ""}>${state.skillHost.scan?.permission_delta?.requires_review ? "Approve upgrade" : "Install"}</button>
        </div>
        ${state.skillHost.scan ? `<div class="skill-scan-result ${state.skillHost.scan.installable ? "ready" : "blocked"}"><strong>${state.skillHost.scan.installable ? "Scan passed" : "Scan blocked"}</strong><span>${state.skillHost.scan.file_count} files / ${state.skillHost.scan.total_bytes} bytes / ${state.skillHost.scan.signature}</span>${(state.skillHost.scan.blockers || []).map((item) => `<small>${escapeHtml(`${item.code}: ${item.message}`)}</small>`).join("")}${state.skillHost.scan.permission_delta?.requires_review ? `<small class="danger-text">Requested access: ${escapeHtml([
          ...(state.skillHost.scan.permission_delta.added_tools || []).map((item) => `tool ${item}`),
          ...(state.skillHost.scan.permission_delta.added_capabilities || []).map((item) => `capability ${item}`),
          ...(state.skillHost.scan.permission_delta.requested_permission_scopes || state.skillHost.scan.permission_delta.added_permission_scopes || []).map((item) => `scope ${item}`),
          ...(state.skillHost.scan.permission_delta.added_scripts || []).map((item) => `script ${item}`),
        ].join(", "))}</small>` : ""}</div>` : ""}
        ${remoteCatalogHtml}
        <div class="skill-host-grid">
          <div class="registry-record-list skill-package-list">
            ${packages.length ? packages.map((item) => `
              <article class="skill-package-row ${item.skill_id === state.skillHost.selectedId ? "selected" : ""}">
                <button data-action="select-skill-package" data-id="${escapeHtml(item.skill_id)}">
                  <span><strong>${escapeHtml(item.name)}</strong>${renderOpenStandardSkillBadge(item)}<small>${escapeHtml(`${item.skill_id} v${item.version} / ${item.source} / ${item.status}`)}</small></span>
                </button>
                <button class="mini-button" data-action="toggle-skill-package" data-id="${escapeHtml(item.skill_id)}" data-enabled="${item.enabled ? "false" : "true"}" ${state.skillHost.loading || item.status === "error" ? "disabled" : ""}>${item.enabled ? "Disable" : item.source === "bundled" ? "Enable" : "Enable & approve"}</button>
              </article>
            `).join("") : '<p class="muted">No executable Skill packages discovered.</p>'}
          </div>
          <div class="skill-package-detail">
            ${selectedPackage ? `
              <div class="registry-form-title"><strong>${escapeHtml(selectedPackage.name)}</strong>${renderOpenStandardSkillBadge(selectedPackage)}<span>${escapeHtml(selectedPackage.description)}</span></div>
              <p class="skill-tool-list">Tools: ${escapeHtml((selectedPackage.allowed_tools || []).join(", ") || "none")}</p>
              <p class="skill-tool-list">Activation: ${escapeHtml(selectedPackage.activation_policy || "advisory")} / Trust: ${escapeHtml(selectedPackage.trust_level || "unverified")}</p>
              ${selectedPackage.error ? `<p class="danger-text">${escapeHtml(selectedPackage.error)}</p>` : ""}
              <pre>${escapeHtml(packageDetail?.instructions || "Select the package to load its exact SKILL.md instructions.")}</pre>
            ` : '<p class="muted">Select a package to inspect its instructions and declared tools.</p>'}
          </div>
        </div>
        <div class="skill-invocation-list">
          <strong>Recent invocations</strong>
          ${invocations.slice(0, 8).map((item) => `<span><code>${escapeHtml(item.skill_id)}</code><small>${escapeHtml(item.status)} / ${escapeHtml(item.activation_source || "model")} / ${escapeHtml(item.verification_status || "pending")} / ${escapeHtml(item.session_id)}</small></span>`).join("") || '<p class="muted">No Skill invocations yet.</p>'}
        </div>
      </section>
      <details class="advanced-technical-details legacy-skill-registry" ${skills.length && selectedId ? "open" : ""}>
      <summary><span>Legacy Skill Registry</span><small>${escapeHtml(`${skills.length} skill(s) kept for older Workflows`)}</small></summary>
      <div class="registry-manager-header">
        <div>
          <h4>Legacy Skill Registry</h4>
          <p>${skills.length} skill(s)</p>
        </div>
        <button class="mini-button" data-action="new-skill">New</button>
      </div>
      <div class="registry-record-list">
        ${
          skills.length
            ? skills
                .map(
                  (skill) => `
                    <button class="registry-record ${skill.skill_id === selectedId ? "selected" : ""}" data-action="edit-skill" data-id="${escapeHtml(skill.skill_id)}">
                      <span>
                        <strong>${escapeHtml(skill.skill_id)}</strong>
                        <small>${escapeHtml(skill.category || "general")} / ${escapeHtml((skill.allowed_tools || []).join(", ") || "no-tools")}</small>
                      </span>
                      <span class="badge ${skill.status === "active" ? "success" : "neutral"}">${escapeHtml(skill.status)}</span>
                    </button>
                  `,
                )
                .join("")
            : '<p class="muted">No skills yet.</p>'
        }
      </div>
      <div class="registry-form">
        <div class="form-grid compact">
          <label>ID<input value="${escapeHtml(editor.skillId)}" data-field="skill.skillId" ${editor.mode === "edit" ? "disabled" : ""} /></label>
          <label>Status
            <select data-field="skill.status">
              <option value="active" ${editor.status === "active" ? "selected" : ""}>active</option>
              <option value="disabled" ${editor.status === "disabled" ? "selected" : ""}>disabled</option>
            </select>
          </label>
          <label>Name<input value="${escapeHtml(editor.name)}" data-field="skill.name" /></label>
          <label>Category<input value="${escapeHtml(editor.category)}" data-field="skill.category" /></label>
          <label class="span-2">Description<textarea rows="2" data-field="skill.description">${escapeHtml(editor.description)}</textarea></label>
          <label>Allowed tools<input value="${escapeHtml(editor.allowedToolsText)}" data-field="skill.allowedToolsText" /></label>
          <label>Tags<input value="${escapeHtml(editor.tagsText)}" data-field="skill.tagsText" /></label>
          <label class="span-2">Input schema JSON<textarea class="code" rows="4" data-field="skill.inputSchemaText">${escapeHtml(editor.inputSchemaText)}</textarea></label>
          <label class="span-2">Output contract JSON<textarea class="code" rows="4" data-field="skill.outputContractText">${escapeHtml(editor.outputContractText)}</textarea></label>
          <label class="span-2">Metadata JSON<textarea class="code" rows="4" data-field="skill.metadataText">${escapeHtml(editor.metadataText)}</textarea></label>
        </div>
        <div class="registry-actions">
          <button class="primary" data-action="save-skill" ${state.registrySaving ? "disabled" : ""}>${state.registrySaving ? "Saving..." : "Save skill"}</button>
          <button class="secondary danger-action" data-action="disable-skill" ${state.registryDisabling || editor.mode !== "edit" || editor.status === "disabled" ? "disabled" : ""}>${state.registryDisabling ? "Disabling..." : "Disable"}</button>
        </div>
      </div>
      </details>
    </div>
  `;
}
