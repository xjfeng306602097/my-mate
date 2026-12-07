import {
  taskExecutionRouteHasOverride,
  taskExecutionRouteLabel,
  taskExecutionRoutePreferenceLabel,
  buildTaskExecutionRouteModel,
} from "./task-execution-route-model.js";
import { groupWorkflowChoices, taskComposerWorkflowSearchValue } from "./task-composer-model.js";

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function createTaskComposerView(dependencies = {}) {
  const escapeHtml = dependencies.escapeHtml || defaultEscapeHtml;
  const getComposer = dependencies.getComposer || (() => ({}));
  const getPlanner = dependencies.getPlanner || (() => ({}));
  const getTemplates = dependencies.getTemplates || (() => []);
  const getDetail = dependencies.getDetail || (() => null);
  const getPublishedTemplates = dependencies.getPublishedTemplates || ((templates) => templates);
  const getConversationTargets = dependencies.getConversationTargets || (() => []);
  const getSelectedConversationTarget = dependencies.getSelectedConversationTarget || ((targets) => targets[0] || null);

  function renderTaskExecutionRouteChoices(model, workflows, workflowSearchMarkup = "") {
    const grouped = groupWorkflowChoices(workflows);
    const emptyFilterLine = '<p class="task-route-empty-filter" data-task-route-empty-filter hidden>No matching Workflows.</p>';
    // Workflows the person saved themselves are one tap away; the search box and the
    // "no match" line sit with them when they exist, because that is where people look.
    const renderWorkflowButton = (template) => {
      const name = template.name || template.template_id;
        const stepCount = template.nodes?.length || template.node_count || 0;
        return `<button type="button" role="menuitem" data-action="select-task-route" data-mode="template" data-template-id="${escapeHtml(template.template_id)}" data-task-route-search-value="${escapeHtml(taskComposerWorkflowSearchValue(template))}" ${model.locked ? "disabled" : ""}><span><strong>${escapeHtml(name)}</strong><small>${escapeHtml(`v${template.version} / ${stepCount} steps`)}</small></span>${model.preference.template_id === template.template_id ? '<span class="badge success">Selected</span>' : ""}</button>`;
    };
    const savedSection = grouped.saved.length
      ? `<section class="task-route-menu-section task-route-saved-workflows" aria-label="Your saved workflows"><p class="task-route-section-title">Your saved workflows</p>${workflowSearchMarkup}${grouped.saved.map(renderWorkflowButton).join("")}${emptyFilterLine}</section>`
      : "";
    return `<div class="task-route-menu task-route-option-list" role="menu">
      <button type="button" role="menuitem" data-action="select-task-route" data-mode="auto" ${model.locked ? "disabled" : ""}><span><strong>Automatic (recommended)</strong><small>Let My Mate choose the smallest suitable route and delegate only when useful.</small></span>${model.preference.mode === "auto" ? '<span class="badge success">Selected</span>' : ""}</button>
      <button type="button" role="menuitem" data-action="select-task-route" data-mode="workflow" ${model.locked ? "disabled" : ""}><span><strong>Plan as a workflow</strong><small>Break the Task into steps with assigned Agents. You review the plan before anything starts.</small></span>${model.preference.mode === "workflow" ? '<span class="badge success">Selected</span>' : ""}</button>
      <button type="button" role="menuitem" data-action="select-task-route" data-mode="direct" ${model.locked ? "disabled" : ""}><span><strong>Main Agent only</strong><small>Keep the Task in the Main Agent without delegation.</small></span>${model.preference.mode === "direct" ? '<span class="badge success">Selected</span>' : ""}</button>
      ${savedSection}
      ${grouped.other.length ? `<details class="task-route-menu-section task-route-workflows"><summary>Advanced: published Workflows</summary><div class="task-route-workflows-content">${grouped.saved.length ? "" : workflowSearchMarkup}${grouped.other.map(renderWorkflowButton).join("")}${grouped.saved.length ? "" : emptyFilterLine}</div></details>` : ""}
    </div>`;
  }

  function renderConversationModelPicker(options = {}) {
    const conversationTargets = Array.isArray(options.conversationTargets) ? options.conversationTargets : [];
    const selectedTarget = options.selectedTarget || conversationTargets.find(target => target.connection.metadata?.desktop_local !== true) || null;
    const targetDetail = options.targetDetail || "Model used by the Main Agent for this conversation.";
    if (!conversationTargets.length) return "";
    const selectedLabel = selectedTarget ? selectedTarget.displayModel || `${selectedTarget.connection.name} / ${selectedTarget.model}` : "Choose a model";
    const planning = getPlanner()?.planning === true;
    return `<details class="task-chat-model-picker">
      <summary title="${escapeHtml(`${targetDetail} ${selectedLabel}`)}" aria-label="Conversation model: ${escapeHtml(selectedLabel)}"><span class="task-chat-model-label">Model</span><strong>${escapeHtml(selectedTarget?.displayModel || selectedTarget?.model || "Choose model")}</strong><span class="task-chat-model-chevron" aria-hidden="true">&#8964;</span></summary>
      <div class="conversation-model-popover"><header><strong>Conversation model</strong><small>Main Agent replies only</small></header><div class="task-route-menu task-route-option-list" role="menu">
        ${conversationTargets.map((target) => {
          const selected = selectedTarget?.connection.connection_id === target.connection.connection_id && selectedTarget.model === target.model;
          return `<button type="button" role="menuitem" data-action="select-conversation-model" data-connection-id="${escapeHtml(target.connection.connection_id)}" data-model="${escapeHtml(target.model)}" ${planning ? "disabled" : ""}><span><strong>${escapeHtml(target.displayModel || target.model)}</strong><small>${escapeHtml(target.connection.name)}</small></span>${selected ? '<span class="badge success">Selected</span>' : ""}</button>`;
        }).join("")}
      </div></div>
    </details>`;
  }

  function renderTaskExecutionOptions(detail = getDetail()) {
    const planner = getPlanner();
    const routeModel = buildTaskExecutionRouteModel({ detail, planner, templates: getTemplates() });
    const workflows = getPublishedTemplates(getTemplates());
    const routeLabel = taskExecutionRoutePreferenceLabel(routeModel);
    const currentPathLabel = taskExecutionRouteLabel(routeModel);
    const currentPath = routeModel.preference.mode === "auto" && routeModel.actualMode !== "pending"
      ? `<p class="task-route-current"><span>Current request</span><strong>${escapeHtml(currentPathLabel)}</strong></p>` : "";
    const open = getComposer()?.routeMenuOpen === true;
    const workflowSearch = workflows.length > 5 ? `<div class="task-route-search"><input type="search" data-field="taskRoute.query" aria-label="Search Workflows" placeholder="Search Workflows" autocomplete="off" spellcheck="false" /><span data-task-route-filter-count>${workflows.length}</span></div>` : "";
    return `<details class="task-execution-options" ${open ? "open" : ""}><summary title="Execution mode: ${escapeHtml(routeLabel)}" aria-label="Execution mode: ${escapeHtml(routeLabel)}" data-action="toggle-task-execution-options"><span class="task-execution-options-label">Execution</span><strong>${escapeHtml(routeLabel)}</strong><span class="task-execution-options-chevron" aria-hidden="true">&#8964;</span></summary><div class="task-execution-options-popover"><section><strong>How should this Task run?</strong><small>Automatic is recommended. My Mate may delegate or create a reviewable workflow when the task benefits from it. You will be asked before a workflow starts.</small>${currentPath}${renderTaskExecutionRouteChoices(routeModel, workflows, workflowSearch)}</section></div></details>`;
  }

  return { renderConversationModelPicker, renderTaskExecutionOptions, renderTaskExecutionRouteChoices };
}

export function filterTaskExecutionRouteChoices(input) {
  const popover = input?.closest?.(".task-execution-options-popover");
  if (!popover) return;
  const query = String(input.value || "").trim().toLocaleLowerCase();
  const workflowButtons = [...popover.querySelectorAll("[data-task-route-search-value]")];
  let visibleCount = 0;
  workflowButtons.forEach((button) => { const visible = !query || button.dataset.taskRouteSearchValue.includes(query); button.hidden = !visible; if (visible) visibleCount += 1; });
  const count = popover.querySelector("[data-task-route-filter-count]");
  if (count) count.textContent = query ? `${visibleCount} of ${workflowButtons.length}` : `${workflowButtons.length}`;
  const empty = popover.querySelector("[data-task-route-empty-filter]");
  if (empty) empty.hidden = visibleCount !== 0;
}
