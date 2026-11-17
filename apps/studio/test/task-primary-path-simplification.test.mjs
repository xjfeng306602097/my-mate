import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createAppRenderHarness, createStudioState, indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";
import { renderNextStepSection, taskNeedsUserAction } from "../src/task-panel-view.js";

const source = readAppSource();
const composerSource = readFileSync(new URL("../src/task-composer-view.js", import.meta.url), "utf8");
const functions = indexAppFunctions(source);

function functionSource(name) {
  const entry = functions.get(name);
  assert.ok(entry, `Missing app.js function ${name}`);
  return entry.source;
}

test("new Tasks show Model and DAG execution as two flat composer controls", () => {
  const renderer = functionSource("renderOrchestratorWorkbench");
  const workspaceSelector = functionSource("selectNewTaskWorkspace");
  const sender = functionSource("sendOrchestratorMessage");
  assert.match(renderer, /renderConversationModelPicker\(\{ conversationTargets/u);
  assert.match(renderer, /renderTaskExecutionOptions\(null\)/u);
  assert.doesNotMatch(renderer, /task-start-model-setup/u);
  assert.doesNotMatch(renderer, /renderTaskComposerSettings/u);
  assert.doesNotMatch(renderer, /renderTaskExecutionRouteControl\(null\)/u);
  assert.match(renderer, /verifiedConnection \? "" :/u);
  assert.doesNotMatch(renderer, /Model verified/u);
  assert.match(renderer, /class="task-start-suggestions"/u);
  assert.match(renderer, /data-action="use-task-starter"/u);
  assert.match(renderer, /class="task-start-context"/u);
  assert.match(renderer, /class="task-start-workspace-picker"/u);
  assert.match(renderer, /data-action="select-task-workspace"/u);
  assert.match(renderer, /project\.projectId === activeWorkspaceProjectId/u);
  assert.match(renderer, /state\.desktop\.loading \|\| planningBlocksTaskComposerSend\(\)/u);
  assert.match(renderer, /class="primary task-start-button"[\s\S]*aria-label=/u);
  assert.match(source, /action === "use-task-starter"[\s\S]*state\.planner\.intent = button\.dataset\.prompt[\s\S]*taskInput\?\.focus/u);
  assert.match(source, /action === "select-task-workspace"[\s\S]*selectNewTaskWorkspace/u);
  assert.match(workspaceSelector, /await selectDesktopProject\(projectId, registeredProjectId\)/u);
  assert.doesNotMatch(workspaceSelector, /resetToNewTaskSurface/u);
  assert.match(sender, /state\.desktop\.loading[\s\S]*Workspace selection to finish/u);
});

test("a fresh profile renders one model setup action", () => {
  const state = createStudioState({
    missions: [],
    providerConnections: [],
    registryLoading: false,
    desktop: { workspace: null, projects: [], available: false, loading: false },
  });
  const { renderOrchestratorWorkbench } = createAppRenderHarness({
    functions: ["renderOrchestratorWorkbench"],
    exclude: [
      "getWorkspaceMissionSpec",
      "currentTaskExecutionRouteModel",
      "getConversationTargets",
      "getSelectedConversationTarget",
      "providerConnectionSetupState",
      "planningBlocksTaskComposerSend",
      "workspaceMentionFiles",
      "renderWorkspaceMentionPickerContent",
      "renderConversationModelPicker",
      "renderTaskExecutionOptions",
      "escapeHtml",
    ],
    globals: {
      getWorkspaceMissionSpec: () => null,
      currentTaskExecutionRouteModel: () => ({ preference: { mode: "auto" } }),
      getConversationTargets: () => [],
      getSelectedConversationTarget: () => null,
      providerConnectionSetupState: () => ({ disabledVerifiedConnections: [] }),
      planningBlocksTaskComposerSend: () => false,
      workspaceMentionFiles: () => [],
      renderWorkspaceMentionPickerContent: () => "",
      renderConversationModelPicker: () => "",
      renderTaskExecutionOptions: () => "",
      taskExecutionRoutePreferenceLabel: () => "Automatic",
      escapeHtml: (value) => String(value ?? ""),
    },
    state,
  }).fns;

  const html = renderOrchestratorWorkbench();
  assert.equal((html.match(/data-action="open-studio-setup"/gu) || []).length, 1);
  assert.match(html, /Connect a model to start/u);
  assert.match(html, /class="task-start-starters" open/);
  assert.doesNotMatch(html, /task-start-ownership-summary/);
  state.missions = [{ session_id: "existing-task" }];
  assert.doesNotMatch(renderOrchestratorWorkbench(), /class="task-start-starters" open/);
});

test("legacy Mission intake also keeps one conversation-first primary action", () => {
  const renderer = functionSource("renderMissionWorkspace");
  assert.match(renderer, /Start conversation/u);
  assert.doesNotMatch(renderer, />Generate DAG</u);
  assert.doesNotMatch(renderer, />Plan Task</u);
});

test("the conversation owns the Task column; Next step lives in the Task panel with one Next action", () => {
  const state = createStudioState({
    workspaceDetail: { session: { session_id: "session-1", title: "Review report" }, messages: [] },
    browserPreview: { expanded: false },
    desktop: { workspace: null, projects: [], available: false },
  });
  const calls = [];
  const { renderOrchestratorWorkbench, renderTaskNextStep } = createAppRenderHarness({
    functions: ["renderOrchestratorWorkbench", "renderTaskNextStep"],
    exclude: [
      "getWorkspaceMissionSpec",
      "currentTaskExecutionRouteModel",
      "getConversationTargets",
      "getSelectedConversationTarget",
      "providerConnectionSetupState",
      "planningBlocksTaskComposerSend",
      "workspaceMentionFiles",
      "renderWorkspaceMentionPickerContent",
      "renderConversationModelPicker",
      "renderTaskExecutionOptions",
      "buildTaskExperience",
      "activeTaskPreview",
      "renderTaskGuidance",
      "renderGeneratedDecisionQueue",
      "renderTaskConversationRail",
      "renderTaskPreviewSurface",
      "escapeHtml",
    ],
    globals: {
      getWorkspaceMissionSpec: () => null,
      currentTaskExecutionRouteModel: () => ({ preference: { mode: "auto" } }),
      getConversationTargets: () => [],
      getSelectedConversationTarget: () => null,
      providerConnectionSetupState: () => ({ disabledVerifiedConnections: [] }),
      planningBlocksTaskComposerSend: () => false,
      workspaceMentionFiles: () => [],
      renderWorkspaceMentionPickerContent: () => "",
      renderConversationModelPicker: () => "",
      renderTaskExecutionOptions: () => "",
      buildTaskExperience: () => ({ guidance: { phase: "decision", statusLabel: "Needs your decision", tone: "warn" } }),
      activeTaskPreview: () => null,
      renderTaskGuidance: (_detail, _experience, options) => `<section data-task-guidance data-in-panel="${options?.inPanel === true}">GUIDANCE</section>`,
      renderGeneratedDecisionQueue: (_detail, _experience, options) => {
        calls.push(options);
        return '<section data-task-decisions>DECISIONS</section>';
      },
      renderTaskConversationRail: () => '<section data-task-conversation>CONVERSATION</section>',
      renderTaskPreviewSurface: () => "",
      escapeHtml: (value) => String(value ?? ""),
      taskNeedsUserAction,
      renderNextStepSection,
    },
    state,
  }).fns;

  const center = renderOrchestratorWorkbench();
  assert.match(center, /data-task-conversation/u);
  assert.doesNotMatch(center, /data-task-guidance|data-task-decisions/u);

  const panel = renderTaskNextStep(state.workspaceDetail);
  assert.match(panel, /<details class="task-panel-section task-next-step-section" data-task-panel-section="next" data-default-open="true" open>/u);
  assert.match(panel, /data-task-guidance data-in-panel="true"[\s\S]*data-task-decisions/u);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.showPrimaryAction, false);
});

test("conversation Model and DAG execution remain separate flat controls", () => {
  const options = functionSource("renderTaskExecutionOptions");
  const modelPicker = functionSource("renderConversationModelPicker");
  const routeChoices = functionSource("renderTaskExecutionRouteChoices");
  const conversation = functionSource("renderTaskConversationRail");
  assert.match(options, /<details class="task-execution-options"/u);
  assert.match(options, /<span class="task-execution-options-label">DAG<\/span>/u);
  assert.match(options, /aria-label="DAG execution:/u);
  assert.match(options, /<strong>Execution mode<\/strong>/u);
  assert.match(options, /workflows\.length > 5[\s\S]*data-field="taskRoute\.query"/u);
  assert.doesNotMatch(options, /Conversation model/u);
  assert.doesNotMatch(options, /Model override/u);
  assert.match(modelPicker, /<details class="task-chat-model-picker">/u);
  assert.match(modelPicker, /<span class="task-chat-model-label">Model<\/span>/u);
  assert.match(modelPicker, /data-action="select-conversation-model"/u);
  assert.doesNotMatch(modelPicker, /<select/u);
  assert.match(modelPicker, /if \(!conversationTargets\.length\) return ""/u);
  assert.doesNotMatch(modelPicker, /Model unavailable/u);
  assert.doesNotMatch(modelPicker, /Verification required/u);
  assert.match(routeChoices, /Main Agent only/u);
  assert.match(routeChoices, /Reset to automatic/u);
  assert.doesNotMatch(routeChoices, /<strong>Auto<\/strong>/u);
  assert.match(conversation, /renderConversationModelPicker\(\{ conversationTargets/u);
  assert.match(conversation, /renderTaskExecutionOptions\(state\.workspaceDetail\)/u);
  assert.doesNotMatch(conversation, /renderTaskComposerSettings/u);
  assert.doesNotMatch(conversation, /task-chat-context-controls">\$\{renderTaskExecutionRouteControl/u);
  assert.match(source, /action === "select-conversation-model"[\s\S]*conversationProviderConnectionId = button\.dataset\.connectionId[\s\S]*conversationModel = button\.dataset\.model/u);
  assert.match(functionSource("filterTaskExecutionRouteChoices"), /data-task-route-search-value[\s\S]*button\.hidden = !visible[\s\S]*data-task-route-empty-filter/u);
  assert.match(source, /input\[data-field='taskRoute\.query'\][\s\S]*filterTaskExecutionRouteChoices\(event\.target\)/u);
});

test("non-actionable activity has no empty Next step disclosure and retains its controls", () => {
  const { renderTaskNextStep } = createAppRenderHarness({
    functions: ["renderTaskNextStep"],
    exclude: ["buildTaskExperience", "renderTaskGuidance", "renderGeneratedDecisionQueue"],
    globals: {
      renderTaskGuidance: () => '<section data-task-guidance><button data-action="task-autopilot-pause">Pause</button></section>',
      renderGeneratedDecisionQueue: () => "",
      taskNeedsUserAction,
      renderNextStepSection,
    },
  }).fns;
  const html = renderTaskNextStep({}, { guidance: { phase: "running" } });
  assert.match(html, /<section class="task-activity-state">/);
  assert.match(html, /data-action="task-autopilot-pause"/);
  assert.doesNotMatch(html, /data-task-panel-section="next"/);
  const guidance = functionSource("renderTaskGuidance");
  assert.match(guidance, /!options\.inPanel && guidance\.stage && hasWorkflow/);
  assert.match(guidance, /!options\.inPanel && signals\.length/);
});

test("conversation header exposes Task activity beside its local controls", () => {
  const entry = functionSource("renderTaskActivityHeaderEntry");
  const conversation = functionSource("renderTaskConversationRail");

  assert.match(entry, />Task activity</u);
  assert.match(entry, /data-action="open-task-rail-tab"/u);
  assert.match(entry, /data-tab="task"/u);
  assert.match(entry, /buildTaskRunbook\(detail \|\| \{\}\)/u);
  assert.match(conversation, /task-conversation-header-actions">\$\{renderTaskActivityHeaderEntry\(state\.workspaceDetail\)\}/u);
});

test("active Task uses one state-driven header and keeps composer state near the input", () => {
  const taskHeaderBreadcrumb = functionSource("renderTaskHeaderBreadcrumb");
  const taskHeader = functionSource("renderTaskHeaderContext");
  const taskWorkspaceHeader = functionSource("renderTaskWorkspaceHeader");
  const conversation = functionSource("renderTaskConversationRail");
  const surfaceRefresh = functionSource("renderTaskWorkspaceSurface");
  const navigation = functionSource("renderDesktopNav");
  const sidebarFooter = functionSource("renderDesktopSidebarFooter");

  assert.match(taskHeaderBreadcrumb, /data-task-header-breadcrumb/u);
  assert.match(taskHeaderBreadcrumb, /class="task-header-breadcrumb"/u);
  assert.match(taskHeaderBreadcrumb, /taskHeaderWorkspaceName\(detail\)/u);
  assert.match(taskHeader, /data-task-header-context/u);
  assert.match(taskHeader, /class="task-header-context"/u);
  assert.match(taskHeader, /getTaskConversationTarget\(detail\)/u);
  assert.doesNotMatch(taskHeader, /statusLabel/u);
  assert.match(taskWorkspaceHeader, /renderTaskHeaderBreadcrumb\(detail\)/u);
  assert.match(taskWorkspaceHeader, /class="title-row task-header-title-row"/u);
  assert.match(taskWorkspaceHeader, /renderTaskHeaderContext\(detail\)/u);
  assert.match(conversation, /class="task-composer-context"/u);
  assert.match(conversation, /task-composer-context-status/u);
  assert.match(conversation, /placeholder="Add context or adjust direction\.\.\."/u);
  assert.match(surfaceRefresh, /topbarContent\.innerHTML = renderTaskWorkspaceHeader\(state\.workspaceDetail\)/u);
  assert.match(navigation, /class="desktop-nav-new-task"/u);
  assert.match(navigation, /data-action="new-task"/u);
  assert.doesNotMatch(navigation, /desktop-nav-footer/u);
  assert.match(sidebarFooter, /class="desktop-nav-footer"/u);
  assert.match(sidebarFooter, /data-nav="settings"/u);
  assert.match(source, /\$\{renderDesktopSidebarContent\(\)\}\s*\$\{renderDesktopSidebarFooter\(\)\}\s*<div class="studio-sidebar-resize-handle"/u);
});

test("Provider waiting and timeout recovery remain visible in the Task conversation", () => {
  const messages = functionSource("renderOrchestratorConversation");
  const conversation = functionSource("renderTaskConversationRail");
  const liveUpdate = functionSource("updateConversationStreamDom");
  const checkpointResume = functionSource("resumeTaskCheckpoint");
  const latestInstructionResume = functionSource("resumeLatestTaskInstruction");

  assert.match(messages, /class="conversation-phase" role="status" aria-live="polite"/u);
  assert.match(messages, /stream\.phase\?\.summary/u);
  assert.match(liveUpdate, /phaseNode\.textContent = stream\.phase\?\.summary/u);
  assert.match(liveUpdate, /phaseNode\.dataset\.phase = stream\.phase\?\.phase/u);
  assert.match(conversation, /conversation_provider_timeout/u);
  assert.match(conversation, /Model response timed out/u);
  assert.match(conversation, /data-action="open-conversation-model-picker">Switch model/u);
  assert.match(conversation, /data-action="resume-task-checkpoint"[\s\S]*Retry now/u);
  assert.match(source, /action === "open-conversation-model-picker"[\s\S]*picker\.open = true[\s\S]*querySelector\("summary"\)\?\.focus/u);
  assert.match(checkpointResume, /state\.conversationStream = \{[\s\S]*Resuming from the saved checkpoint/u);
  assert.match(checkpointResume, /if \(state\.planning\) return;/u);
  assert.match(checkpointResume, /await openConversationSocket\(sessionId\)[\s\S]*request_id: requestId/u);
  assert.match(checkpointResume, /const acceptedResponse = await request\(/u);
  assert.doesNotMatch(checkpointResume, /const accepted = await request\(/u);
  assert.match(checkpointResume, /acceptedResponse\?\.accepted !== true/u);
  assert.match(checkpointResume, /let accepted = false;/u);
  assert.match(checkpointResume, /if \(!accepted && !handedOffToActiveRequest\) state\.planning = false;/u);
  assert.match(source, /conversation_turn_in_progress[\s\S]*showing its current progress/u);
  assert.match(latestInstructionResume, /getSelectedConversationTarget\(getConversationTargets\(\)\) \|\| getTaskConversationTarget/u);
});

test("conversation usage lives in the collapsible left sidebar instead of the conversation", () => {
  const sidebarUsage = functionSource("renderSidebarConversationUsage");
  const workspaceTree = functionSource("renderDesktopWorkspaceTree");
  const orchestratorSidebar = functionSource("renderOrchestratorSidebarContent");
  const conversation = functionSource("renderTaskConversationRail");
  const messages = functionSource("renderOrchestratorConversation");

  assert.match(sidebarUsage, /<details class="sidebar-conversation-usage/u);
  assert.match(sidebarUsage, /<strong>Conversation usage<\/strong>/u);
  assert.match(sidebarUsage, /<strong>Tokens<\/strong>/u);
  assert.match(sidebarUsage, /<strong>Run details<\/strong>/u);
  assert.match(sidebarUsage, /state\.ui\.conversationUsageExpanded \? "open"/u);
  assert.match(source, /if \(event\.target\.isConnected\) state\.ui\.conversationUsageExpanded = event\.target\.open/u);
  assert.match(source, /if \(usageBody\) usageBody\.scrollTop = usageScrollTop/u);
  assert.match(workspaceTree, /\$\{renderSidebarConversationUsage\(\)\}/u);
  assert.match(orchestratorSidebar, /\$\{renderSidebarConversationUsage\(\)\}/u);
  assert.doesNotMatch(conversation, /renderSidebarConversationUsage/u);
  assert.doesNotMatch(conversation, /conversation-usage-summary/u);
  assert.doesNotMatch(conversation, /long-task-runtime/u);
  assert.doesNotMatch(messages, /conversation-turn-usage/u);
});

test("conversation search locates matching messages and wraps previous or next navigation", () => {
  const conversation = functionSource("renderTaskConversationRail");
  const search = functionSource("applyConversationSearch");
  const highlight = functionSource("highlightConversationSearchText");
  const { nextConversationSearchIndex } = createAppRenderHarness({
    functions: ["nextConversationSearchIndex"],
    state: createStudioState(),
  }).fns;

  assert.match(conversation, /data-action="open-conversation-search"/u);
  assert.match(conversation, /data-field="conversation\.query"/u);
  assert.match(conversation, /previous-conversation-search-match/u);
  assert.match(conversation, /next-conversation-search-match/u);
  assert.match(search, /\[data-conversation-search-item\]/u);
  assert.match(search, /\[data-conversation-search-text\]/u);
  assert.match(highlight, /mark\.className = `conversation-search-mark/u);
  assert.match(source, /key\.toLowerCase\(\) === "f"[\s\S]*openConversationSearch\(\)/u);
  assert.equal(nextConversationSearchIndex(0, 3, 1), 1);
  assert.equal(nextConversationSearchIndex(2, 3, 1), 0);
  assert.equal(nextConversationSearchIndex(0, 3, -1), 2);
  assert.equal(nextConversationSearchIndex(4, 0, 1), 0);
});

test("workflow command opens the flat DAG execution control", () => {
  const options = functionSource("renderTaskExecutionOptions");
  const sendMessage = functionSource("sendOrchestratorMessage");
  assert.match(options, /state\.ui\.taskRouteMenuOpen \? "open" : ""/u);
  assert.match(options, /data-action="toggle-task-execution-options"/u);
  assert.match(sendMessage, /workflowCommand\.kind === "open_picker"[\s\S]*state\.ui\.taskRouteMenuOpen = true/u);
  assert.match(source, /action === "toggle-task-execution-options"[\s\S]*state\.ui\.taskRouteMenuOpen = !state\.ui\.taskRouteMenuOpen/u);
});

test("execution control uses user-facing language and keeps automatic routing explicit", () => {
  const options = composerSource;
  const choices = composerSource;
  assert.match(options, /Execution mode/u);
  assert.match(options, /How should this Task run\?/u);
  assert.doesNotMatch(options, /<span class="task-execution-options-label">DAG<\/span>/u);
  assert.match(choices, /Automatic \(recommended\)/u);
  assert.match(choices, /Advanced: published Workflows/u);
});

test("workflow inspection drawer exposes a complete keyboard focus contract", () => {
  const activityView = readFileSync(new URL("../src/task-activity-view.js", import.meta.url), "utf8");
  const app = source;
  assert.match(activityView, /role="dialog" aria-modal="true" aria-labelledby="\$\{drawerTitleId\}"/u);
  assert.match(activityView, /id="\$\{drawerTitleId\}"/u);
  assert.match(activityView, /Close workflow details/u);
  assert.match(app, /\.task-workflow-inspection-drawer/u);
  assert.match(app, /focusInspection:\s*\(\)\s*=>\s*\{[\s\S]*?const sessionId = getWorkspaceSessionId\(state\.workspaceDetail\);[\s\S]*?const dagId = state\.taskWorkflowInspection\?\.dagId;[\s\S]*?activeStudioModal\(\) !== drawer/u);
  assert.match(app, /restoreInspectionFocus: \(\) =>/u);
  assert.match(app, /taskWorkflowInspectionTrigger = button/u);
});

test("Escape closes the topmost command palette before a Task rail or underlying modal", () => {
  const keydownHandler = source.slice(source.indexOf('document.addEventListener("keydown", (event) => {'));
  const paletteEscape = keydownHandler.indexOf('key === "Escape" && state.commandPaletteOpen');
  const dialogEscape = keydownHandler.indexOf('state.ui.dialog && key === "Escape"');
  const artifactEscape = keydownHandler.indexOf('key === "Escape" && state.artifactPreview.open');
  const railEscape = keydownHandler.indexOf('key === "Escape" && state.activeNav === "orchestrator" && taskRailIsVisible()');

  assert.ok(paletteEscape >= 0, "command palette Escape handling is present");
  assert.ok(dialogEscape > paletteEscape, "command palette closes before the underlying dialog");
  assert.ok(artifactEscape > paletteEscape, "command palette closes before the underlying preview");
  assert.ok(railEscape > paletteEscape, "command palette closes before the background Task rail");
  assert.match(keydownHandler.slice(paletteEscape, dialogEscape), /event\.preventDefault\(\);[\s\S]*closeCommandPalette\(\);[\s\S]*return;/u);
  assert.match(functionSource("activeStudioModal"), /"\.command-palette"/u);
});

test("primary navigation keeps stable geometry and avoids stale async redraws", () => {
  const desktopNav = functionSource("renderDesktopNav");
  const switchNav = functionSource("switchDesktopNav");
  const switchTab = functionSource("switchDesktopNavigationTab");

  assert.match(source, /<main class="app-shell studio-navigation-shell/u);
  assert.match(desktopNav, /const inboxOpenCount = getInboxOpenCount\(\)/u);
  assert.match(desktopNav, /desktop-nav-tab-count \$\{inboxOpenCount \? "" : "is-empty"\}/u);
  assert.match(switchNav, /resources\.inbox\?\.phase === "idle"[\s\S]*state\.activeNav === "inbox"\) render\(\)/u);
  assert.match(switchNav, /resources\.schedules\?\.phase === "idle"[\s\S]*state\.activeNav === "scheduled"\) render\(\)/u);
  assert.match(switchTab, /if \(nextTab === currentTab\) \{\s*return;/u);
  assert.doesNotMatch(switchTab, /if \(nextTab === currentTab\) \{\s*render\(\)/u);
});

test("Proposal only forces Agent selection when automatic assignment needs repair", () => {
  const assignment = functionSource("renderProposalAssignmentEditor");
  assert.match(assignment, /const assignmentNeedsRepair/u);
  assert.match(assignment, /uses Agent defaults/u);
  assert.match(assignment, /<summary>Change Agent<\/summary>/u);
  assert.match(assignment, /Assignment needs attention before this plan can start/u);
});

test("Proposal keeps one primary decision and hides routine plan operations", () => {
  const proposal = functionSource("renderDagProposalSummary");
  assert.match(proposal, /const hasProposalOverrides/u);
  assert.match(proposal, /Save Agent change/u);
  assert.match(proposal, /<summary>Plan options<\/summary>/u);
  assert.match(proposal, /Approve & start/u);
});
