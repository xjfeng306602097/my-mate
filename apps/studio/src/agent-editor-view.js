import { agentConnectionOptions, agentRoutingMode, isUsableAgentConnection, modelOptionsForConnection } from "./agent-model-binding-model.js";
import { isRemoteSkillSource } from "./remote-skill-catalog.js";
import { AGENT_SKILL_MODES, DEFAULT_WORKSPACE_DENY_GLOBS, agentContractJsonCustomized, deepSeekHarnessConnections, agentRecommendedSettingsCustomized, agentSkillMode, buildAgentSkillSelectionModel, unknownDeniedSkillIds } from "./agent-editor-model.js";

function agentValidationAttributes(issues, field) {
  const ids = issues.filter((issue) => issue.field === field).map((issue) => issue.id);
  return ids.length ? `aria-invalid="true" aria-errormessage="${ids.join(" ")}"` : "";
}

function renderAgentAdvancedPolicy(draft, escapeHtml) {
  return `<section class="agent-editor-section agent-recommended-policy">
      <div class="agent-section-title"><strong>Runtime defaults</strong><small>Memory, continuation, sandbox, budget, catalog, and permission ceilings.</small></div>
      <div class="agent-runtime-defaults">
        <div class="agent-runtime-group agent-runtime-metadata">
          <div class="agent-runtime-group-heading"><strong>Catalog metadata</strong><small>How this Agent is found and recognized.</small></div>
          <div class="agent-runtime-metadata-grid">
            <label for="agent-description">Catalog summary<textarea id="agent-description" rows="2" data-field="agentDefinition.description" placeholder="Short summary shown in the Agent catalog.">${escapeHtml(draft.description)}</textarea></label>
            <label for="agent-capability-tags">Capability tags<input id="agent-capability-tags" data-field="agentDefinition.capabilityTags" value="${escapeHtml(draft.capabilityTags)}" placeholder="frontend, typescript, accessibility" /></label>
          </div>
        </div>
        <div class="agent-runtime-group">
          <div class="agent-runtime-group-heading"><strong>Runtime parameters</strong><small>Limits applied when this Agent runs.</small></div>
          <div class="agent-runtime-parameter-grid">
            <label>Autonomy ceiling<select data-field="agentDefinition.autonomyMode">${["review_first", "assisted", "autopilot"].map((mode) => `<option value="${mode}" ${draft.autonomyMode === mode ? "selected" : ""}>${mode.replace("_", " ")}</option>`).join("")}</select></label>
            <label>Memory writes<select data-field="agentDefinition.memoryWriteMode">${["disabled", "review", "automatic"].map((mode) => `<option value="${mode}" ${draft.memoryWriteMode === mode ? "selected" : ""}>${mode}</option>`).join("")}</select></label>
            <label>Compress at %<input type="number" min="50" max="95" data-field="agentDefinition.compressionThreshold" value="${escapeHtml(String(draft.compressionThreshold))}" /></label>
            <label>Continuation rounds<input type="number" min="0" max="32" data-field="agentDefinition.continuationRounds" value="${escapeHtml(String(draft.continuationRounds))}" /></label>
            <label>Sandbox<select data-field="agentDefinition.sandbox">${(draft.executor === "deepseek-harness" ? ["auto", "docker", "isolated"] : ["auto", "docker", "isolated", "local"]).map((mode) => `<option value="${mode}" ${draft.sandbox === mode ? "selected" : ""}>${mode}</option>`).join("")}</select></label>
            <label>Timeout seconds<input type="number" min="30" max="86400" data-field="agentDefinition.timeoutSeconds" value="${escapeHtml(String(draft.timeoutSeconds))}" /></label>
            <label>Maximum tool rounds<input type="number" min="1" max="128" data-field="agentDefinition.maxToolRounds" value="${escapeHtml(String(draft.maxToolRounds))}" /></label>
          </div>
          <div class="agent-runtime-toggle-grid" aria-label="Runtime capabilities">
            <label class="agent-runtime-toggle" title="Durable task memory."><input type="checkbox" data-field="agentDefinition.memoryEnabled" ${draft.memoryEnabled ? "checked" : ""} /><span>Memory</span></label>
            <label class="agent-runtime-toggle" title="Retrieve relevant memory before turns."><input type="checkbox" data-field="agentDefinition.automaticRecall" ${draft.automaticRecall ? "checked" : ""} /><span>Automatic recall</span></label>
            <label class="agent-runtime-toggle" title="Compact context before limits."><input type="checkbox" data-field="agentDefinition.compressionEnabled" ${draft.compressionEnabled ? "checked" : ""} /><span>Context compression</span></label>
            <label class="agent-runtime-toggle" title="Allow Workspace reads within the configured ceiling."><input type="checkbox" data-field="agentDefinition.workspaceRead" ${draft.workspaceRead ? "checked" : ""} /><span>Workspace read</span></label>
            <label class="agent-runtime-toggle" title="Allow Workspace writes, still subject to user authorization."><input type="checkbox" data-field="agentDefinition.workspaceWrite" ${draft.workspaceWrite ? "checked" : ""} /><span>Workspace write</span></label>
          </div>
        </div>
        <div class="agent-runtime-group">
          <div class="agent-runtime-group-heading"><strong>Access boundaries</strong><small>Capability and Workspace path ceilings.</small></div>
          <div class="agent-runtime-path-grid">
            <label>Denied capabilities<input data-field="agentDefinition.deniedTools" value="${escapeHtml(draft.deniedTools)}" /></label>
            <label>Readable paths<input data-field="agentDefinition.workspaceReadGlobs" value="${escapeHtml(draft.workspaceReadGlobs)}" placeholder="src/**, docs/**" /></label>
            <label>Writable paths<input data-field="agentDefinition.workspaceWriteGlobs" value="${escapeHtml(draft.workspaceWriteGlobs)}" placeholder="test/**" /></label>
            <label class="agent-runtime-wide" for="agent-workspace-deny-globs">Additional denied paths<input id="agent-workspace-deny-globs" data-field="agentDefinition.workspaceDenyGlobs" value="${escapeHtml(draft.workspaceDenyGlobs)}" placeholder="private/**, output/secrets/**" /></label>
          </div>
          <div class="agent-deny-baseline" aria-label="Always denied paths">
            <div><strong>Security baseline</strong><small>Always active and cannot be removed.</small></div>
            <div class="agent-deny-baseline-chips">${DEFAULT_WORKSPACE_DENY_GLOBS.map((glob) => `<span class="agent-deny-chip">${escapeHtml(glob)}</span>`).join("")}</div>
          </div>
        </div>
      </div>
  </section>`;
}

export function renderAgentDefinitionEditor(state, {
  getAgentSkillOptions, agentDraftValidationDetails, emptyAgentDefinitionDraft,
  connections = state.providerConnections,
  escapeHtml, parseCsv, formatWorkspaceTimestamp,
}) {
  const orchestration = state.agentOrchestration;
  const draft = orchestration.agentDraft;
  const editing = !!orchestration.editingAgentId;
  const skillOptions = getAgentSkillOptions();
  const skillSelection = buildAgentSkillSelectionModel(skillOptions, draft.lockedSkills, {
    query: orchestration.agentSkillQuery,
    resultPage: orchestration.agentSkillResultPage,
    selectedPage: orchestration.agentSkillSelectedPage,
  });
  orchestration.agentSkillResultPage = skillSelection.results.page;
  orchestration.agentSkillSelectedPage = skillSelection.selected.page;
  const visibleSkillResultIds = new Set(skillSelection.results.items.map((skill) => skill.id));
  const selectedSkillMode = agentSkillMode(draft);
  const unknownDeniedSkills = unknownDeniedSkillIds(draft.deniedSkills, skillOptions);
  const capabilityOptions = state.agentCapabilities.filter((capability) => capability.kind === "tool" && capability.enabled !== false);
  const selectedCapabilities = new Set(parseCsv(draft.allowedTools));
  const deniedCapabilities = new Set(parseCsv(draft.deniedTools));
  const validationIssues = agentDraftValidationDetails(draft);
  const activeValidationIssues = orchestration.agentValidationVisible ? validationIssues : [];
  const deepSeekHarness = draft.executor === "deepseek-harness";
  const eligibleConnections = deepSeekHarness ? deepSeekHarnessConnections(connections) : connections;
  const activeConnections = agentConnectionOptions(eligibleConnections, draft.connectionId);
  const selectedModelBinding = modelOptionsForConnection(eligibleConnections, draft.connectionId, draft.model);
  const selectedConnection = selectedModelBinding.connection;
  const selectedConnectionUsable = isUsableAgentConnection(selectedConnection);
  const routingMode = agentRoutingMode(draft);
  const modelBindingInherited = routingMode === "inherit";
  const modelBindingReady = modelBindingInherited || (selectedConnectionUsable && draft.model && !selectedModelBinding.unavailableModel);
  const recommendedSettingsCustomized = agentRecommendedSettingsCustomized(draft, emptyAgentDefinitionDraft());
  const inputContractCustomized = agentContractJsonCustomized(draft.inputContractText);
  const outputContractCustomized = agentContractJsonCustomized(draft.outputContractText);
  const roles = [
    ["orchestrator", "Main Orchestrator"],
    ["specialist", "Specialist"],
    ["reviewer", "Reviewer"],
    ["supervisor", "Supervisor"],
    ["worker", "General Worker"],
  ];
  const capabilityPresets = [
    ["read-only", "Read only", "Read the Workspace without writing files or running commands."],
    ["workspace-write", "Workspace write", "Read and update Workspace files; command execution stays off."],
    ["custom", "Custom", "Review every tool, Skill, and permission ceiling."],
  ];
  const skillModes = [
    [AGENT_SKILL_MODES.automatic, "Automatic", "The system activates installed Skills that fit the task."],
    [AGENT_SKILL_MODES.locked, "Selected only", "Only the Skills selected below may be activated."],
    [AGENT_SKILL_MODES.none, "Disabled", "Dynamic activation and the selected allowlist are both disabled."],
  ];
  const routingModes = [
    ["inherit", "Inherit", "Use the model selected by the Task or Orchestrator."],
    ["preferred", "Prefer", "Use this model when available, but allow Task override or fallback."],
    ["pinned", "Pin", "Always require this exact Connection and model."],
  ];
  const capabilityPresetDescription = capabilityPresets.find(([value]) => value === draft.capabilityPreset)?.[2] || "";
  const skillModeDescription = skillModes.find(([value]) => value === selectedSkillMode)?.[2] || "";
  const routingModeDescription = routingModes.find(([value]) => value === routingMode)?.[2] || "";
  return `<section class="agent-editor" data-agent-editor-key="${escapeHtml(editing ? orchestration.editingAgentId : "new-agent")}" aria-label="${editing ? "Edit Agent" : "New Agent"}">
    <header class="agent-editor-header">
      <div><span class="agent-eyebrow">${editing ? `${escapeHtml(orchestration.editingAgentId)} / immutable version` : "New capability profile"}</span><h3>${editing ? escapeHtml(draft.name) : "Create an Agent"}</h3><p>Identity, responsibility, capabilities, contracts, and model routing.</p></div>
      <button class="icon-button" data-action="close-agent-creator" title="Close editor" aria-label="Close editor">&times;</button>
    </header>
    ${orchestration.agentValidationVisible && validationIssues.length ? `<div class="agent-editor-validation alert danger" role="alert"><strong>Finish required fields before publishing</strong><ul>${validationIssues.map((issue) => `<li id="${escapeHtml(issue.id)}">${escapeHtml(issue.message)}</li>`).join("")}</ul></div>` : orchestration.agentDraftRestored ? `<div class="agent-editor-validation alert info" role="status"><strong>Local draft restored</strong><span>Review the changes, save again, or publish when ready.</span></div>` : ""}
    <div class="agent-editor-scroll">
      <section class="agent-editor-section">
        <div class="agent-section-title"><strong>Overview</strong><small>Reusable identity and ownership boundary.</small></div>
        <div class="form-grid compact">
          <label for="agent-name">Name<input id="agent-name" data-field="agentDefinition.name" value="${escapeHtml(draft.name)}" placeholder="Research Analyst" ${agentValidationAttributes(activeValidationIssues, "name")} /></label>
          <label for="agent-role">Role<select id="agent-role" data-field="agentDefinition.role">${roles.map(([id, label]) => `<option value="${id}" ${draft.role === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>
          <label class="span-2" for="agent-responsibility">Responsibility<textarea id="agent-responsibility" rows="3" data-field="agentDefinition.responsibility" placeholder="The outcome this Agent owns." ${agentValidationAttributes(activeValidationIssues, "responsibility")}>${escapeHtml(draft.responsibility)}</textarea></label>
        </div>
      </section>
      <section class="agent-editor-section">
        <div class="agent-section-title"><strong>Instructions</strong><small>Stable operating guidance for every binding.</small></div>
        <label for="agent-system-prompt">How it works<textarea id="agent-system-prompt" rows="7" data-field="agentDefinition.systemPrompt">${escapeHtml(draft.systemPrompt)}</textarea></label>
      </section>
      <section class="agent-editor-section">
        <div class="agent-section-title"><strong>What it can do</strong><small>Start with a safe preset. Custom exposes the complete capability and Skill policy.</small></div>
        <fieldset class="agent-capability-presets agent-compact-choice" aria-label="Capability preset" aria-describedby="agent-capability-preset-description">
          ${capabilityPresets.map(([value, label, description]) => `<label class="agent-capability-preset ${draft.capabilityPreset === value ? "selected" : ""}" for="agent-capability-preset-${value}" title="${escapeHtml(description)}"><input id="agent-capability-preset-${value}" type="radio" name="agent-capability-preset" data-field="agentDefinition.capabilityPreset" value="${value}" ${draft.capabilityPreset === value ? "checked" : ""} /><span><strong>${label}</strong></span></label>`).join("")}
        </fieldset>
        <p id="agent-capability-preset-description" class="agent-choice-hint">${escapeHtml(capabilityPresetDescription)}</p>
        ${draft.capabilityPreset === "custom" ? `
        <div class="agent-capability-toolbar"><span class="agent-capability-legend"><span class="badge neutral">Available</span><span class="badge success">Authorized</span><span class="badge danger">Restricted</span></span><div class="agent-inline-actions"><button class="secondary compact-button" data-action="agent-capability-batch" data-mode="authorize-safe" type="button">Authorize safe</button><button class="secondary compact-button" data-action="agent-capability-batch" data-mode="restrict-sensitive" type="button">Restrict sensitive</button><button class="secondary compact-button" data-action="agent-capability-batch" data-mode="clear" type="button">Clear</button></div></div>
        <div class="agent-capability-grid" data-agent-capabilities role="list" aria-label="Agent capabilities">${capabilityOptions.length ? capabilityOptions.map((capability) => { const capabilityId = capability.capability_id; const capabilityState = deniedCapabilities.has(capabilityId) ? "restricted" : selectedCapabilities.has(capabilityId) ? "authorized" : "available"; return `<article class="agent-capability-card state-${capabilityState}" role="listitem"><header><div><strong>${escapeHtml(capability.name || capabilityId)}</strong><small>${escapeHtml(capabilityId)}</small></div><span class="badge ${capabilityState === "authorized" ? "success" : capabilityState === "restricted" ? "danger" : "neutral"}">${capabilityState === "authorized" ? "Authorized" : capabilityState === "restricted" ? "Restricted" : "Available"}</span></header><p>${escapeHtml(capability.description || "No description available.")}</p><div class="agent-capability-meta"><span>${escapeHtml(`${capability.executor} / ${capability.risk_level}`)}</span>${capability.enabled === false ? '<span class="badge danger">Disabled</span>' : ""}</div><div class="agent-capability-states" role="radiogroup" aria-label="${escapeHtml(capability.name || capabilityId)} access"><button type="button" role="radio" aria-checked="${capabilityState === "available"}" class="${capabilityState === "available" ? "selected" : ""}" data-action="set-agent-capability-state" data-capability-id="${escapeHtml(capabilityId)}" data-state="available">Available</button><button type="button" role="radio" aria-checked="${capabilityState === "authorized"}" class="${capabilityState === "authorized" ? "selected" : ""}" data-action="set-agent-capability-state" data-capability-id="${escapeHtml(capabilityId)}" data-state="authorized">Authorize</button><button type="button" role="radio" aria-checked="${capabilityState === "restricted"}" class="${capabilityState === "restricted" ? "selected danger" : ""}" data-action="set-agent-capability-state" data-capability-id="${escapeHtml(capabilityId)}" data-state="restricted">Restrict</button></div></article>`; }).join("") : '<p class="muted">No registered tool capability is available.</p>'}</div>
        <div class="agent-skill-heading"><strong>Skill usage</strong><small>Choose one policy whose controls match the runtime behavior.</small></div>
        <fieldset class="agent-skill-mode agent-compact-choice" aria-label="Skill usage mode" aria-describedby="agent-skill-mode-description">
          ${skillModes.map(([value, label, description]) => `<label class="agent-skill-mode-option ${selectedSkillMode === value ? "selected" : ""}" for="agent-skill-mode-${value}" title="${escapeHtml(description)}"><input id="agent-skill-mode-${value}" type="radio" name="agent-skill-mode" data-field="agentDefinition.skillMode" value="${value}" ${selectedSkillMode === value ? "checked" : ""} /><span><strong>${label}</strong></span></label>`).join("")}
        </fieldset>
        <p id="agent-skill-mode-description" class="agent-choice-hint">${escapeHtml(skillModeDescription)}</p>
        ${selectedSkillMode === AGENT_SKILL_MODES.locked ? `<div class="agent-skill-locked-panel">
          <div class="agent-skill-selector">
            <section class="agent-skill-list-panel agent-skill-search-panel" aria-label="Search available Skills">
              <header class="agent-skill-list-header"><span><strong>Find Skills</strong><small>Search installed Skills by name, ID, description, category, or source.</small></span><span class="badge neutral" data-agent-skill-result-count>${escapeHtml(String(skillSelection.results.total))}</span></header>
              <div class="agent-skill-search-toolbar">
                <label class="agent-skill-filter" for="agent-skill-filter"><span class="sr-only">Search installed Skills</span><input id="agent-skill-filter" type="search" data-field="agentDefinition.skillFilter" value="${escapeHtml(orchestration.agentSkillQuery)}" placeholder="Search Skills" autocomplete="off" /></label>
                <button class="secondary compact-button" type="button" data-action="toggle-agent-skillhub" aria-expanded="${orchestration.agentSkillHubOpen}">${orchestration.agentSkillHubOpen ? "Close SkillHub" : "Load from SkillHub"}</button>
              </div>
              ${orchestration.agentSkillHubOpen ? `<div class="agent-skillhub-loader">
                <div class="agent-skillhub-heading"><span><strong>Load a Skill package</strong><small>Packages are scanned before installation. A loaded Skill is added to this Agent only after it becomes ready.</small></span><button type="button" class="text-button" data-action="open-agent-skill-library">Open Skill Library</button></div>
                <div class="agent-skillhub-fields">
                  <label>Source<select data-field="agentDefinition.skillHubSourceId"><option value="">Local package</option>${(state.skillHost.sources || []).filter((source) => source.enabled !== false && !isRemoteSkillSource(source)).map((source) => `<option value="${escapeHtml(source.source_id)}" ${orchestration.agentSkillHubSourceId === source.source_id ? "selected" : ""}>${escapeHtml(`${source.name} / ${source.kind}`)}</option>`).join("")}</select></label>
                  <label>Package directory<input data-field="agentDefinition.skillHubPath" value="${escapeHtml(orchestration.agentSkillHubPath)}" placeholder="C:\\path\\to\\skill-package" /></label>
                </div>
                ${orchestration.agentSkillHubScan ? `<div class="agent-skillhub-scan ${orchestration.agentSkillHubScan.installable ? "ready" : "blocked"}"><strong>${orchestration.agentSkillHubScan.installable ? "Security scan passed" : "Security scan blocked this package"}</strong><small>${escapeHtml(`${orchestration.agentSkillHubScan.file_count || 0} files / ${orchestration.agentSkillHubScan.total_bytes || 0} bytes / ${orchestration.agentSkillHubScan.signature || "unknown signature"}`)}</small>${orchestration.agentSkillHubScan.permission_delta?.requires_review ? `<small class="danger-text">Requested access: ${escapeHtml([
                  ...(orchestration.agentSkillHubScan.permission_delta.added_tools || []).map((item) => `tool ${item}`),
                  ...(orchestration.agentSkillHubScan.permission_delta.added_capabilities || []).map((item) => `capability ${item}`),
                  ...(orchestration.agentSkillHubScan.permission_delta.requested_permission_scopes || orchestration.agentSkillHubScan.permission_delta.added_permission_scopes || []).map((item) => `scope ${item}`),
                  ...(orchestration.agentSkillHubScan.permission_delta.added_scripts || []).map((item) => `script ${item}`),
                ].join(", ") || "review required")}</small>` : ""}</div>` : ""}
                ${orchestration.agentSkillHubError ? `<p class="agent-field-warning" role="alert">${escapeHtml(orchestration.agentSkillHubError)}</p>` : ""}
                <div class="agent-skillhub-actions"><button type="button" class="secondary compact-button" data-action="scan-agent-skillhub" ${orchestration.agentSkillHubLoading || !orchestration.agentSkillHubPath.trim() ? "disabled" : ""}>${orchestration.agentSkillHubLoading ? "Working..." : "Scan"}</button><button type="button" class="primary compact-button" data-action="load-agent-skillhub" ${orchestration.agentSkillHubLoading || !orchestration.agentSkillHubScan?.installable ? "disabled" : ""}>${orchestration.agentSkillHubScan?.permission_delta?.requires_review ? "Approve & load" : "Load & add"}</button></div>
              </div>` : ""}
              <div class="agent-skill-list" role="list">${skillOptions.map((skill) => `<article class="agent-skill-list-row" role="listitem" data-agent-skill-result-row data-agent-skill-result-id="${escapeHtml(skill.id)}" ${visibleSkillResultIds.has(skill.id) ? "" : "hidden"}><span><strong>${escapeHtml(skill.name)}</strong><small>${escapeHtml(`${skill.id}${skill.version ? ` / v${skill.version}` : ""}`)}</small>${skill.description ? `<small class="agent-skill-description">${escapeHtml(skill.description)}</small>` : ""}</span><span class="badge ${skill.sourceLabel === "SkillHub" ? "success" : "neutral"}">${escapeHtml(skill.sourceLabel)}</span><button type="button" class="mini-button" data-action="add-agent-skill" data-skill-id="${escapeHtml(skill.id)}" ${draft.lockedSkills.includes(skill.id) ? "disabled" : ""}>${draft.lockedSkills.includes(skill.id) ? "Added" : "Add"}</button></article>`).join("")}</div>
              <p class="muted agent-skill-empty" data-agent-skill-filter-empty ${skillSelection.results.total ? "hidden" : ""}>No ready Skill matches this search. Load one from SkillHub or the Skill Library.</p>
              <footer class="agent-skill-list-footer"><span data-agent-skill-result-range>${escapeHtml(`${skillSelection.results.rangeStart}-${skillSelection.results.rangeEnd} of ${skillSelection.results.total}`)}</span><div class="agent-skill-pagination"><button type="button" data-action="agent-skill-results-page" data-agent-skill-result-previous data-page="${skillSelection.results.page - 1}" ${skillSelection.results.page <= 1 ? "disabled" : ""} aria-label="Previous available Skills page">&#8249;</button><span data-agent-skill-result-page>${skillSelection.results.page} / ${skillSelection.results.pageCount}</span><button type="button" data-action="agent-skill-results-page" data-agent-skill-result-next data-page="${skillSelection.results.page + 1}" ${skillSelection.results.page >= skillSelection.results.pageCount ? "disabled" : ""} aria-label="Next available Skills page">&#8250;</button></div></footer>
            </section>
            <section class="agent-skill-list-panel agent-skill-selected-panel" aria-label="Selected Skills">
              <header class="agent-skill-list-header"><span><strong>Selected Skills</strong><small>This is the allowlist saved with the Agent version.</small></span><span class="badge ${skillSelection.selected.total ? "success" : "neutral"}">${escapeHtml(String(skillSelection.selected.total))}</span></header>
              <div class="agent-skill-list" role="list">${skillSelection.selected.items.length ? skillSelection.selected.items.map((skill) => `<article class="agent-skill-list-row ${skill.available === false ? "is-unavailable" : ""}" role="listitem"><span><strong>${escapeHtml(skill.name)}</strong><small>${escapeHtml(`${skill.id}${skill.version ? ` / v${skill.version}` : ""}`)}</small>${skill.description ? `<small class="agent-skill-description">${escapeHtml(skill.description)}</small>` : ""}</span><span class="badge ${skill.available === false ? "danger" : "success"}">${escapeHtml(skill.available === false ? "Unavailable" : skill.sourceLabel || "Selected")}</span><button type="button" class="mini-button danger-action" data-action="remove-agent-skill" data-skill-id="${escapeHtml(skill.id)}">Remove</button></article>`).join("") : '<p class="muted agent-skill-empty">No Skills selected yet. Add from search results or SkillHub.</p>'}</div>
              <footer class="agent-skill-list-footer"><span>${escapeHtml(`${skillSelection.selected.rangeStart}-${skillSelection.selected.rangeEnd} of ${skillSelection.selected.total}`)}</span><div class="agent-skill-pagination"><button type="button" data-action="agent-skill-selected-page" data-page="${skillSelection.selected.page - 1}" ${skillSelection.selected.page <= 1 ? "disabled" : ""} aria-label="Previous selected Skills page">&#8249;</button><span>${skillSelection.selected.page} / ${skillSelection.selected.pageCount}</span><button type="button" data-action="agent-skill-selected-page" data-page="${skillSelection.selected.page + 1}" ${skillSelection.selected.page >= skillSelection.selected.pageCount ? "disabled" : ""} aria-label="Next selected Skills page">&#8250;</button></div></footer>
            </section>
          </div>
        </div>` : ""}
        ` : `<p class="agent-capability-preset-summary muted">The preset is applied to the same capability policy used at runtime. Choose Custom to inspect or narrow individual permissions and Skills.</p>`}
        <div class="form-grid compact agent-skill-deny-list">
          <label class="span-2" for="agent-denied-skills">Excluded Skills<input id="agent-denied-skills" data-field="agentDefinition.deniedSkills" value="${escapeHtml(draft.deniedSkills)}" placeholder="Comma-separated Skill IDs" list="skill-options" aria-describedby="agent-denied-skills-help agent-denied-skills-warning" /></label>
          <small id="agent-denied-skills-help" class="span-2 muted">Exclusions apply in every Skill usage mode.</small>
          <p id="agent-denied-skills-warning" class="span-2 agent-field-warning" role="alert" ${unknownDeniedSkills.length ? "" : "hidden"}>${unknownDeniedSkills.length ? escapeHtml(`Unknown Skill ID${unknownDeniedSkills.length === 1 ? "" : "s"}: ${unknownDeniedSkills.join(", ")}. These exclusions will not match an installed Skill.`) : ""}</p>
        </div>
      </section>
      <section class="agent-editor-section">
        <div class="agent-section-title"><strong>Execution contract</strong><small>Structured handoff and acceptance boundary.</small></div>
        <div class="form-grid compact agent-contract-primary">
          <label for="agent-acceptance-criteria">Acceptance criteria<textarea id="agent-acceptance-criteria" rows="4" data-field="agentDefinition.acceptanceCriteriaText" placeholder="One criterion per line">${escapeHtml(draft.acceptanceCriteriaText)}</textarea></label>
          <label for="agent-verification-steps">Verification steps<textarea id="agent-verification-steps" rows="4" data-field="agentDefinition.verificationStepsText" placeholder="One check per line">${escapeHtml(draft.verificationStepsText)}</textarea></label>
        </div>
        <div class="agent-contract-json-grid">
          <details class="agent-contract-json" ${inputContractCustomized || activeValidationIssues.some((issue) => issue.field === "inputContractText") ? "open" : ""}><summary><span><strong>Input JSON contract</strong><small>${inputContractCustomized ? "Customized" : "Optional advanced schema"}</small></span></summary><label for="agent-input-contract">Input JSON<textarea id="agent-input-contract" class="code" rows="5" data-field="agentDefinition.inputContractText" ${agentValidationAttributes(activeValidationIssues, "inputContractText")}>${escapeHtml(draft.inputContractText)}</textarea></label></details>
          <details class="agent-contract-json" ${outputContractCustomized || activeValidationIssues.some((issue) => issue.field === "outputContractText") ? "open" : ""}><summary><span><strong>Output JSON contract</strong><small>${outputContractCustomized ? "Customized" : "Optional advanced schema"}</small></span></summary><label for="agent-output-contract">Output JSON<textarea id="agent-output-contract" class="code" rows="5" data-field="agentDefinition.outputContractText" ${agentValidationAttributes(activeValidationIssues, "outputContractText")}>${escapeHtml(draft.outputContractText)}</textarea></label></details>
        </div>
      </section>
      <details class="agent-recommended-settings" ${recommendedSettingsCustomized || activeValidationIssues.some((issue) => issue.field === "modelBinding") ? "open" : ""}>
        <summary><span><strong>Recommended settings</strong><small>${recommendedSettingsCustomized ? "Customized — review the values carried into this version" : "Model, memory, runtime, and path defaults"}</small></span></summary>
      <section class="agent-editor-section agent-model-binding-section">
        <div class="agent-section-title"><strong>Model routing</strong><small>Agent identity stays independent from credentials. The final Connection and model are frozen in each run snapshot.</small></div>
        <div class="agent-routing-mode agent-compact-choice" role="radiogroup" aria-label="Model routing mode" aria-describedby="agent-routing-mode-description">
          ${routingModes.map(([value, label, description]) => `<label class="agent-routing-option ${routingMode === value ? "selected" : ""}" for="agent-routing-${value}" title="${escapeHtml(description)}"><input id="agent-routing-${value}" type="radio" name="agent-routing-mode" data-field="agentDefinition.routingMode" value="${value}" ${routingMode === value ? "checked" : ""} ${deepSeekHarness && value !== "pinned" ? "disabled" : ""} ${agentValidationAttributes(activeValidationIssues, "modelBinding")} /><span><strong>${label}</strong></span></label>`).join("")}
        </div>
        <label>Execution harness<select data-field="agentDefinition.executor"><option value="default">Connection default</option><option value="deepseek-harness" ${deepSeekHarness ? "selected" : ""}>DeepSeek Harness · Worker</option></select></label>
        ${deepSeekHarness ? '<p class="agent-choice-hint">Runs a text task in an isolated DSH Worker. Pin a verified Chat Completions connection and model.</p>' : ""}
        <p id="agent-routing-mode-description" class="agent-choice-hint">${escapeHtml(routingModeDescription)}</p>
        ${selectedConnection?.metadata?.desktop_local === true ? '<p class="agent-choice-hint">Runs on this computer with the local Agent’s default model. Use it in a workflow to analyze or review text.</p>' : ""}
        ${modelBindingInherited ? "" : `<div class="agent-model-binding-grid">
          <label for="agent-provider-connection">Provider Connection<select id="agent-provider-connection" data-field="agentDefinition.connectionId" ${agentValidationAttributes(activeValidationIssues, "modelBinding")}><option value="">Select a Connection</option>${activeConnections.map((connection) => { const usable = isUsableAgentConnection(connection); return `<option value="${escapeHtml(connection.connection_id)}" ${draft.connectionId === connection.connection_id ? "selected" : ""}>${escapeHtml(`${connection.name} / ${connection.provider || connection.protocol || "provider"}${usable ? "" : " (verification required)"}`)}</option>`; }).join("")}</select></label>
          <label for="agent-model">Model<select id="agent-model" data-field="agentDefinition.model" ${draft.connectionId ? "" : "disabled"} ${agentValidationAttributes(activeValidationIssues, "modelBinding")}><option value="">${draft.connectionId ? "Select a model" : "Select a Connection first"}</option>${selectedModelBinding.unavailableModel ? `<option value="${escapeHtml(selectedModelBinding.unavailableModel)}" selected>${escapeHtml(`${selectedModelBinding.unavailableModel} (unavailable)`)}</option>` : ""}${selectedModelBinding.models.map((model) => `<option value="${escapeHtml(model)}" ${draft.model === model ? "selected" : ""}>${escapeHtml(model)}</option>`).join("")}</select></label>
        </div>`}
        <div class="agent-model-binding-summary ${modelBindingReady ? "is-ready" : "is-blocked"}">
          <span class="agent-model-binding-indicator" aria-hidden="true"></span>
          <span><strong>${modelBindingInherited ? "Uses the Task model" : modelBindingReady ? routingMode === "pinned" ? "Pinned and ready" : "Preference ready" : "Model setup required"}</strong><small>${modelBindingInherited ? "The Orchestrator resolves a verified Connection and model when this Agent starts." : selectedConnection ? escapeHtml(`${selectedConnection.name} / ${draft.model || "select a model"}${selectedConnectionUsable ? "" : " / verification required"}`) : "Select an active Connection, then verify it in Settings before publishing."}</small></span>
          ${!modelBindingInherited && selectedConnection && !selectedConnectionUsable ? '<button class="secondary compact-button" type="button" data-action="open-agent-model-settings">Open Settings</button>' : ""}
        </div>
      </section>
      ${renderAgentAdvancedPolicy(draft, escapeHtml)}
      </details>
    </div>
    <footer class="agent-editor-actions"><span>${editing ? `Next version: v${escapeHtml(String((state.agentDefinitions.find((item) => item.agent_id === orchestration.editingAgentId)?.latest_version || 0) + 1))}` : "New draft"}${orchestration.agentDraftSavedAt ? ` / saved ${escapeHtml(formatWorkspaceTimestamp(orchestration.agentDraftSavedAt))}` : ""}</span><div class="agent-editor-action-group">${editing ? `<button class="secondary danger-action" data-action="disable-agent-definition" ${orchestration.saving ? "disabled" : ""}>Disable</button>` : ""}<button class="secondary" data-action="close-agent-creator" type="button">Cancel</button><button class="secondary" data-action="save-agent-draft" type="button" ${orchestration.saving ? "disabled" : ""}>Save draft</button><button class="primary" data-action="create-agent-definition" type="button" ${orchestration.saving ? "disabled" : ""}>${orchestration.saving ? "Publishing..." : editing ? "Review and publish" : "Publish Agent"}</button></div></footer>
  </section>`;
}
