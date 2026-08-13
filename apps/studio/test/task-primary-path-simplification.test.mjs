import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState, indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";

const source = readAppSource();
const functions = indexAppFunctions(source);

function functionSource(name) {
  const entry = functions.get(name);
  assert.ok(entry, `Missing app.js function ${name}`);
  return entry.source;
}

test("new Tasks inherit Auto and a healthy model without showing setup controls", () => {
  const renderer = functionSource("renderOrchestratorWorkbench");
  const workspaceSelector = functionSource("selectNewTaskWorkspace");
  const sender = functionSource("sendOrchestratorMessage");
  assert.match(renderer, /renderTaskExecutionOptions\(null\)/u);
  assert.doesNotMatch(renderer, /renderTaskExecutionRouteControl\(null\)/u);
  assert.match(renderer, /verifiedConnection \? "" :/u);
  assert.doesNotMatch(renderer, /Model verified/u);
  assert.match(renderer, /class="task-start-suggestions"/u);
  assert.match(renderer, /data-action="use-task-starter"/u);
  assert.match(renderer, /class="task-start-context"/u);
  assert.match(renderer, /class="task-start-workspace-picker"/u);
  assert.match(renderer, /data-action="select-task-workspace"/u);
  assert.match(renderer, /project\.projectId === activeWorkspaceProjectId/u);
  assert.match(renderer, /state\.desktop\.loading \|\| state\.planning/u);
  assert.match(renderer, /class="primary task-start-button"[\s\S]*aria-label=/u);
  assert.match(source, /action === "use-task-starter"[\s\S]*state\.planner\.intent = button\.dataset\.prompt[\s\S]*taskInput\?\.focus/u);
  assert.match(source, /action === "select-task-workspace"[\s\S]*selectNewTaskWorkspace/u);
  assert.match(workspaceSelector, /await selectDesktopProject\(projectId, registeredProjectId\)/u);
  assert.doesNotMatch(workspaceSelector, /resetToNewTaskSurface/u);
  assert.match(sender, /state\.desktop\.loading[\s\S]*Workspace selection to finish/u);
});

test("legacy Mission intake also keeps one conversation-first primary action", () => {
  const renderer = functionSource("renderMissionWorkspace");
  assert.match(renderer, /Start conversation/u);
  assert.doesNotMatch(renderer, />Generate DAG</u);
  assert.doesNotMatch(renderer, />Plan Task</u);
});

test("conversation model and Task execution mode are separate composer controls", () => {
  const options = functionSource("renderTaskExecutionOptions");
  const modelPicker = functionSource("renderConversationModelPicker");
  const routeChoices = functionSource("renderTaskExecutionRouteChoices");
  const conversation = functionSource("renderTaskConversationRail");
  assert.match(options, /<details class="task-execution-options"/u);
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
  assert.doesNotMatch(conversation, /task-chat-context-controls">\$\{renderTaskExecutionRouteControl/u);
  assert.match(source, /action === "select-conversation-model"[\s\S]*conversationProviderConnectionId = button\.dataset\.connectionId[\s\S]*conversationModel = button\.dataset\.model/u);
  assert.match(functionSource("filterTaskExecutionRouteChoices"), /data-task-route-search-value[\s\S]*button\.hidden = !visible[\s\S]*data-task-route-empty-filter/u);
  assert.match(source, /input\[data-field='taskRoute\.query'\][\s\S]*filterTaskExecutionRouteChoices\(event\.target\)/u);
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
  assert.match(checkpointResume, /await openConversationSocket\(sessionId\)[\s\S]*request_id: requestId/u);
  assert.match(checkpointResume, /accepted\?\.accepted !== true/u);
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

test("workflow command opens Task options instead of the retired route trigger", () => {
  const options = functionSource("renderTaskExecutionOptions");
  const sendMessage = functionSource("sendOrchestratorMessage");
  assert.match(options, /state\.ui\.taskRouteMenuOpen \? "open" : ""/u);
  assert.match(options, /data-action="toggle-task-execution-options"/u);
  assert.match(sendMessage, /workflowCommand\.kind === "open_picker"[\s\S]*state\.ui\.taskRouteMenuOpen = true/u);
  assert.match(source, /action === "toggle-task-execution-options"[\s\S]*state\.ui\.taskRouteMenuOpen = !state\.ui\.taskRouteMenuOpen/u);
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
