import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

const files = [
  "server.mjs",
  "src/app.js",
  "src/browser-workspace.js",
  "src/human-loop-panel.js",
  "src/task-results-view.js",
  "src/artifact-preview-model.js",
  "src/ui-theme.js",
  "src/harness-theme-controller.js",
  "src/harness-workbench-view.js",
  "src/harness-i18n.js",
  "src/harness-code-blocks.js",
  "src/harness-select.js",
  "src/diff-syntax-highlighter.js",
  "src/subagent-steering-client.js",
  "src/subagent-steering-view.js",
  "src/subagent-steering-controller.js",
  "src/test-fixture-model.js",
  "src/mcp-settings-actions.js",
  "src/memory-settings-actions.js",
  "src/memory-workspace-view.js",
  "src/remote-access-settings.js",
  "src/im-settings-panel.js",
  "src/computer-use-settings-card.js",
  "src/worktree-session-model.js",
  "src/diff-line-comments.js",
  "src/workspace-terminal-panel.js",
  "src/studio-coding-toolbar.js",
  "src/provider-presets-model.js",
  "src/provider-removal-view.js",
  "src/skill-manager-view.js",
  "src/settings-panel-view.js",
  "src/command-palette-model.js",
  "src/execution-queue-view.js",
  "mobile/mobile.js",
  "mobile/sw.js",
  "src/dag-layout.js",
  "src/workflow-progress-view.js",
  "src/workflow-rework-view.js",
  "src/session-workflow-history.js",
  "src/graph-editor-model.js",
  "src/runtime-graph-model.js",
  "src/lifecycle-status-model.js",
  "src/runtime-graph-view.js",
  "src/setup-connection-model.js",
  "src/runtime-evaluation-view.js",
  "src/runtime-node-drawer.js",
  "src/task-guidance-model.js",
  "src/task-activity-controller.js",
  "src/task-activity-store.js",
  "src/task-activity-view.js",
  "src/agent-inspection-controller.js",
  "src/subagent-run-stream.js",
  "src/agent-inspection-store.js",
  "src/agent-inspection-view.js",
  "src/workspace-review-controller.js",
  "src/workspace-file-preview-controller.js",
  "src/task-files-view.js",
  "src/workspace-review-store.js",
  "src/workspace-review-view.js",
  "src/task-timeline-model.js",
  "src/conversation-timeline-model.js",
  "src/task-intelligence-model.js",
  "src/mission-projection-model.js",
  "src/workspace-change-diff-model.js",
  "src/workboard-files-model.js",
  "src/agent-model-binding-model.js",
  "src/agent-editor-model.js",
  "src/agent-editor-view.js",
  "src/agent-conversation-presenter.js",
  "src/agent-run-status-model.js",
  "src/agent-run-grid-model.js",
  "src/agent-dag-polling-model.js",
  "src/agent-dag-liveness-model.js",
  "src/authoring-graph-interaction-model.js",
  "src/proposal-presentation-model.js",
  "src/proposal-workspace-authorization.js",
  "src/workflow-version-model.js",
  "src/workspace-task-tree-model.js",
  "src/task-multi-selection-model.js",
  "src/async-resource-model.js",
  "src/feedback-center-model.js",
  "src/task-execution-route-model.js",
  "src/task-composer-model.js",
  "src/task-composer-store.js",
  "src/task-composer-view.js",
  "src/task-composer-controller.js",
  "src/conversation-usage-model.js",
  "src/task-workspace-model.js",
  "src/studio-sidebar-resize-model.js",
  "src/runtime-graph-fixtures.js",
  "src/runtime-graph-fixture.js",
  "scripts/visual-check.mjs",
  "scripts/task-activity-browser-e2e.mjs",
  "scripts/conversation-ui-regression.mjs",
  "scripts/desktop-workflow-e2e.mjs",
  "scripts/desktop-greeting-files-e2e.mjs",
  "scripts/desktop-dag-file-contract-e2e.mjs",
  "scripts/studio-browser-real-e2e.mjs",
  "scripts/agent-run-grid-desktop-check.mjs",
  "scripts/authoring-graph-visual-check.mjs",
  "scripts/runtime-graph-visual-check.mjs",
];

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

const testFiles = readdirSync("test", { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
  .map((entry) => `test/${entry.name}`)
  .sort();
const tests = spawnSync(process.execPath, ["--test", ...testFiles], {
  stdio: "inherit",
});
if (tests.status !== 0) process.exit(tests.status || 1);

const appSource = readFileSync("src/app.js", "utf8").replace(/\r\n/g, "\n");
const agentEditorSource = readFileSync("src/agent-editor-view.js", "utf8");
const browserWorkspaceSource = readFileSync("src/browser-workspace.js", "utf8");
const taskResultsSource = readFileSync("src/task-results-view.js", "utf8");
const missionProjectionSource = readFileSync("src/mission-projection-model.js", "utf8");
const styleSource = readFileSync("src/styles.css", "utf8");
const taskActivityStyleSource = readFileSync("src/styles/task-activity.css", "utf8");
const taskPreviewStyleSource = readFileSync("src/styles/task-preview.css", "utf8");
const taskComposerStyleSource = readFileSync("src/styles/task-composer.css", "utf8");
const workspaceReviewStyleSource = readFileSync("src/styles/workspace-review.css", "utf8");
const layoutSource = readFileSync("src/dag-layout.js", "utf8");
const runtimeModelSource = readFileSync("src/runtime-graph-model.js", "utf8");
const runtimeViewSource = readFileSync("src/runtime-graph-view.js", "utf8");
const agentConversationPresenterSource = readFileSync("src/agent-conversation-presenter.js", "utf8");
const taskActivityControllerSource = readFileSync("src/task-activity-controller.js", "utf8");
const taskActivityViewSource = readFileSync("src/task-activity-view.js", "utf8");
const agentInspectionControllerSource = readFileSync("src/agent-inspection-controller.js", "utf8");
const agentInspectionViewSource = readFileSync("src/agent-inspection-view.js", "utf8");
const workspaceReviewControllerSource = readFileSync("src/workspace-review-controller.js", "utf8");
const workspaceReviewViewSource = readFileSync("src/workspace-review-view.js", "utf8");
const memoryWorkspaceSource = readFileSync("src/memory-workspace-view.js", "utf8");
const providerRemovalViewSource = readFileSync("src/provider-removal-view.js", "utf8");
const settingsPanelViewSource = readFileSync("src/settings-panel-view.js", "utf8");
const commandPaletteModelSource = readFileSync("src/command-palette-model.js", "utf8");
const executionQueueViewSource = readFileSync("src/execution-queue-view.js", "utf8");
const studioServerSource = readFileSync("server.mjs", "utf8");
const desktopWorkflowE2eSource = readFileSync("scripts/desktop-workflow-e2e.mjs", "utf8");
const smokeMarkers = [
  ["WebSocket proxy downstream error containment", studioServerSource, 'socket.on("error", () => upstreamRequest.destroy())'],
  ["WebSocket proxy upstream error containment", studioServerSource, 'upstreamSocket.on("error"'],
  ["command palette state", appSource, "commandPaletteOpen"],
  ["command palette renderer", appSource, "function renderCommandPalette"],
  ["command palette entry action", appSource, 'data-action="open-command-palette"'],
  ["command palette execution", appSource, "executeCommandPaletteItem"],
  ["keyboard shortcut handler", appSource, 'document.addEventListener("keydown"'],
  ["session keyboard navigation", appSource, "navigateSessionInventory"],
  ["compare focus target", appSource, 'data-workspace-focus="compare"'],
  ["graph focus target", appSource, 'data-workspace-focus="graph"'],
  ["attachment action", appSource, 'data-action="attach-context-file"'],
  ["attachment API call", appSource, "/attachments"],
  ["attachment drop zone", appSource, 'data-attachment-drop-zone="true"'],
  ["attachment file picker action", appSource, 'data-action="pick-context-file"'],
  ["attachment file picker handler", appSource, "createWorkspaceAttachmentsFromFiles"],
  ["workspace context browser", appSource, "function renderWorkspaceContextBrowser"],
  ["workspace context browser action", appSource, 'data-action="attach-workspace-context-reference"'],
  ["desktop workspace bridge", appSource, "globalThis.myMateDesktop"],
  ["workspace-first sidebar tree", appSource, "function renderDesktopWorkspaceTree"],
  ["workspace task grouping model", appSource, "groupWorkspaceTasks"],
  ["workspace task multi-selection model", appSource, "toggleTaskMultiSelection"],
  ["workspace task Ctrl/Cmd selection", appSource, "event.ctrlKey || event.metaKey"],
  ["workspace task bulk archive", appSource, "async function archiveSelectedWorkspaceTasks"],
  ["workspace task bulk archive API", appSource, "/api/sessions/bulk-archive"],
  ["Studio JSON request headers preserve defaults", appSource, "const { headers: optionHeaders = {}, ...fetchOptions } = options"],
  ["Studio bulk archive idempotency proxy", studioServerSource, 'req.headers["idempotency-key"]'],
  ["workspace task selection local refresh", appSource, "if (!renderDesktopWorkspaceTreeSurface()) render();"],
  ["workspace task startup session hydration", appSource, "loadSessions(false)"],
  ["workspace creator modal", appSource, "function renderWorkspaceCreator"],
  ["workspace modal global overlay", appSource, "${renderWorkspaceCreator()}"],
  ["workspace task drag source", appSource, "data-workspace-task-drag-session-id"],
  ["workspace task drop target", appSource, "data-workspace-drop-project-id"],
  ["workspace task durable reassignment", appSource, "async function moveTaskToDesktopProject"],
  ["workspace task local tree refresh", appSource, "function renderDesktopWorkspaceTreeSurface"],
  ["workspace task scroll preservation", appSource, '.orchestrator-sidebar .workspace-tree-list'],
  ["workspace task move performance metric", appSource, "fullRenderDelta"],
  ["workspace task bulk action styles", styleSource, ".workspace-task-bulk-bar"],
  ["Tasks, Scheduled, Inbox, and Advanced navigation tabs", appSource, 'data-action="switch-navigation-tab"'],
  ["Task navigation default", appSource, 'navigationTab: "task"'],
  ["Advanced navigation group", appSource, 'data-tab="advanced"'],
  ["Advanced five destinations", appSource, "const advancedItems = ["],
  ["Settings stays outside Advanced", appSource, 'if (nav === "scheduled" || nav === "inbox" || nav === "settings") return nav;'],
  ["Workflows owns the editor", appSource, '{ id: "library", label: "Workflows", also: ["templates"] }'],
  ["navigation tab ownership", appSource, 'aria-controls="nav-panel-task"'],
  ["Task-first primary navigation", appSource, 'id="nav-tab-task"'],
  ["conversation-first task CTA", appSource, "Start conversation"],
  ["Control Plane status recovery", appSource, "function controlPlaneBanner"],
  ["Workflow editor default view", appSource, 'if (nav === "templates") state.activeView = "template"'],
  ["Workflow editor loads templates without replacing a read-only preview", appSource, 'if (nav === "templates" && !state.workflowPreview && !state.loading && !state.templates.length)'],
  ["Proposal workflow preview navigation", appSource, 'data-action="preview-proposal-workflow"'],
  ["Workflow preview return navigation", appSource, 'data-action="return-from-workflow-preview"'],
  ["workflow generator separate mode", appSource, "function renderWorkflowGenerator"],
  ["published workflow protected edit", appSource, 'data-action="edit-workflow"'],
  ["workflow versions hidden behind history", appSource, "function renderWorkflowVersionHistoryModal"],
  ["workflow family list de-duplication", appSource, "groupWorkflowFamilies(state.templates.filter("],
  ["workflow generator native click retry", desktopWorkflowE2eSource, "await clickUntil("],
  ["delegation drawer cleared across task navigation", appSource, "delegationDrawerWasOpen"],
  ["Agent activity event stream", agentInspectionControllerSource, "function openStream"],
  ["Agent event stream protocol", agentInspectionControllerSource, 'source.addEventListener("agent.event"'],
  ["inline task progress disclosure", appSource, "data-task-progress-disclosure"],
  ["inline task step list", styleSource, ".task-progress-step-list"],
  ["inline task progress segments", styleSource, ".task-progress-segments"],
  ["Preview reload control", browserWorkspaceSource, 'button("task-preview-reload", "Reload"'],
  ["Preview history control", browserWorkspaceSource, 'button("task-preview-back", "Back"'],
  ["Preview origin control reachable from browser menu", browserWorkspaceSource, 'item("task-preview-allow-origin", "Allow another origin")'],
  ["Preview origin feedback states", taskPreviewStyleSource, ".task-preview-origin-feedback.is-error"],
  ["Task browser session strip", browserWorkspaceSource, "data-browser-sessions"],
  ["Task browser takeover controls", browserWorkspaceSource, 'data-action="browser-session-toggle"'],
  ["Task browser site revocation", browserWorkspaceSource, 'data-action="browser-session-revoke"'],
  ["Task browser default mode preference", browserWorkspaceSource, 'data-action="browser-default-mode"'],
  ["blocked Preview navigation recovery", browserWorkspaceSource, 'data-action="task-preview-open-blocked-external"'],
  ["Task browser session styles", taskPreviewStyleSource, ".browser-sessions"],
  ["blocked Preview navigation styles", taskPreviewStyleSource, ".task-preview-blocked"],
  ["conversation screenshot evidence", appSource, 'class="conversation-step-images"'],
  ["Browser width presets are well-formed options", browserWorkspaceSource, '<option value="">Custom width</option><option value="480">'],
  ["Preview narrow rail core grid", styleSource, "grid-template-columns: 30px minmax(116px, 1fr) repeat(3, 30px)"],
  ["Preview expanded toolbar accounts for five trailing controls", styleSource, "repeat(5, 32px)"],
  ["mobile Agent card layout isolation", styleSource, ".agent-delegation-row.agent-delegation-card"],
  ["Agent activity timeline", agentInspectionViewSource, "data-agent-activity-timeline"],
  ["Agent Conversation-first detail tabs", agentInspectionViewSource, '["conversation", "Conversation"], ["outputs", "Outputs"]'],
  ["Agent event stream cleanup", agentInspectionControllerSource, "function closeStream"],
  ["Agent running status projection", agentInspectionControllerSource, "agentDelegationStatusFromEvent"],
  ["Agent running breathing indicator", styleSource, "agent-running-breathe"],
  ["Studio Agent event SSE proxy", studioServerSource, "agent-runs"],
  ["Studio SSE resume cursor forwarding", studioServerSource, 'req.headers["last-event-id"]'],
  ["workflow authoring steps", appSource, "Workflow authoring steps"],
  ["workflow canvas node palette", appSource, "authoring-node-menu-canvas"],
  ["workflow canvas wheel zoom", appSource, 'document.addEventListener("wheel"'],
  ["workflow step inspector", appSource, "function renderWorkflowSelectionInspector"],
  ["workflow authoring no mission rail", appSource, "workflow-authoring-layout"],
  ["workspace-scoped new task", appSource, "beginNewTaskInProject"],
  ["new task automatic workspace binding", appSource, 'ensureDesktopWorkspaceBinding(sessionId, "snapshot-read", false, mentionContext.workspace)'],
  ["conversation progress phase", appSource, 'payload.type === "conversation.phase"'],
  ["reattached conversation keeps Session identity", appSource, 'sessionId: payload.session_id || conversationSocketSessionId'],
  ["desktop workspace picker", appSource, 'data-action="choose-desktop-workspace"'],
  ["Workspace onboarding step", appSource, 'id="setup-tab-workspace"'],
  ["mobile fixed primary navigation", styleSource, "bottom: max(10px, env(safe-area-inset-bottom))"],
  ["desktop workspace browser fallback", appSource, 'class="task-desktop-required"'],
  ["desktop workspace file context", appSource, "desktop_text_content"],
  ["runtime evidence timestamp formatter", runtimeViewSource, "formatTimestamp(item.created_at)"],
  ["task workspace default route", appSource, 'activeNav: "orchestrator"'],
  ["System owns runtime health", appSource, '{ id: "operations", label: "System", also: ["dashboard"] }'],
  ["memory advanced nav item", appSource, '{ id: "memory", label: "Memory" }'],
  ["memory status loader", appSource, "async function loadMemoryStatus"],
  ["memory retrieval search", appSource, 'request("/api/memory-retrieval/search"'],
  ["memory workspace renderer", appSource, "function renderMemoryWorkspace"],
  ["quiet conversation memory entry", memoryWorkspaceSource, "task-memory-disclosure"],
  ["memory searchable management entry", memoryWorkspaceSource, "Search saved memories"],
  ["human-side primary navigation", appSource, 'data-tab="inbox"'],
  ["task one-action entry", appSource, 'data-action="orchestrator-send-message"'],
  ["adaptive task guidance", appSource, "function renderTaskGuidance"],
  ["task recommended advance", appSource, 'data-action="${escapeHtml(guidance.primaryAction)}"'],
  ["task proactive decision action", appSource, 'action === "open-task-inbox"'],
  ["task results first surface", appSource, "function renderTaskResults"],
  ["unified task activity timeline", taskActivityViewSource, "function renderTimeline"],
  ["task activity timeline filter", taskActivityViewSource, 'data-field="taskActivity.filter"'],
  ["task activity feature style layer", taskActivityStyleSource, ".task-workspace-rail"],
  ["task composer feature style layer", taskComposerStyleSource, ".task-execution-options-popover"],
  ["workspace review feature style layer", workspaceReviewStyleSource, ".workspace-change-review-header"],
  ["task activity controller", taskActivityControllerSource, "export function createTaskActivityController"],
  ["workflow inspection view", taskActivityViewSource, "renderTaskWorkflowInspectionModal: renderWorkflowInspection"],
  ["task-local change review", workspaceReviewViewSource, "Review & apply"],
  ["task execution overview", appSource, 'component: "execution_overview"'],
  ["compact task result row", taskResultsSource, 'class="task-result-file"'],
  ["task result preview action", taskResultsSource, 'data-action="open-artifact-preview"'],
  ["session artifact download", taskResultsSource, 'class="task-result-download'],
  ["artifact syntax highlighting", readFileSync("src/artifact-preview-model.js", "utf8"), "highlighter.highlight"],
  ["artifact syntax highlighting binding", appSource, "highlighter: hljs"],
  ["artifact Mermaid rendering", appSource, "hydrateArtifactMermaidDiagrams"],
  ["artifact Mermaid source fallback", appSource, 'action: "toggle-artifact-mermaid-source"'],
  ["human autonomy settings", appSource, "function saveProductAutonomyMode"],
  ["autonomy controls update in place", appSource, "function syncAutonomyControlState"],
  ["autonomy selected mode no-op", appSource, "persistedMode === nextMode"],
  ["autopilot guarded advance", appSource, "function maybeAutoAdvanceTask"],
  ["task repair guidance", appSource, "deriveRepairGuidance"],
  ["result quality guidance", appSource, "function renderTaskQuality"],
  ["result quality action", appSource, 'action === "check-task-quality"'],
  ["AI-01 durable autopilot API", appSource, "/autopilot/resume"],
  ["AI-01 operator controls", appSource, "function controlTaskAutopilot"],
  ["GENUI-01 component registry", appSource, "function renderGeneratedMissionWorkspace"],
  ["GENUI-01 server plan", appSource, "experience.uiPlan?.blocks"],
  ["SUP-01 alert inbox", appSource, "resolveSupervisionAlert"],
  ["SUP-01 generated repair", appSource, "function renderGeneratedRepair"],
  ["attention inbox loader", appSource, "async function loadInbox"],
  ["workspace change set loader", workspaceReviewControllerSource, "/api/runtime/workspace-change-sets"],
  ["workspace visual diff renderer", workspaceReviewViewSource, "function renderWorkspaceDiff"],
  ["workboard inline Diff preview", workspaceReviewViewSource, "function renderWorkspaceDiffPreviewModal"],
  ["workboard inline Diff action", appSource, 'data-action="open-workspace-diff-preview"'],
  ["conversation turn change receipt", appSource, "function renderConversationChangeReceipt"],
  ["conversation turn timeline", appSource, "function renderConversationTurnTimelineBlock"],
  ["conversation turn timeline model", appSource, "buildConversationTurnTimeline"],
  ["conversation turn timeline cache", appSource, "function cachedConversationLiveTurn"],
  ["sub Agent conversation timeline", agentInspectionViewSource, "(timeline.turns || []).map((turn) => renderTurnTimeline(turn))"],
  ["conversation turn expansion persistence", appSource, "conversationTurnExpanded"],
  ["conversation step expansion persistence", appSource, "conversationStepExpanded"],
  ["conversation change review file selector", workspaceReviewViewSource, 'data-action="select-workspace-diff-preview-file"'],
  ["workspace change review surface", workspaceReviewViewSource, "function renderWorkspaceChangeReview"],
  ["workspace change apply action", workspaceReviewControllerSource, "async function resolve"],
  ["workboard file search", taskResultsSource, 'data-field="workboard.query"'],
  ["workboard bounded pagination", taskResultsSource, "buildWorkboardPage(resultItems"],
  ["workspace external application action", appSource, "openDesktopWorkspaceExternal"],
  ["product settings renderer", appSource, "function renderProductSettingsPanel"],
  ["dashboard renderer", appSource, "function renderDashboardWorkspace"],
  ["dashboard API call", appSource, 'request(`/api/dashboard/summary?${params.toString()}`)'],
  ["dashboard refresh action", appSource, 'data-action="refresh-dashboard"'],
  ["dashboard focus target", appSource, 'data-workspace-focus="dashboard-hotspots"'],
  ["dashboard hotspot action", appSource, 'data-action="open-dashboard-hotspot"'],
  ["dashboard hotspot opener", appSource, "async function openDashboardHotspotSession"],
  ["dashboard observability metrics", appSource, "function renderDashboardObservability"],
  ["dashboard activity chart", appSource, "function renderDashboardActivity"],
  ["dashboard trace evaluation correlation", appSource, "Trace / Event / Evaluation Correlation"],
  ["dashboard cost attribution renderer", appSource, "function renderDashboardCostReport"],
  ["dashboard cost grouping action", appSource, 'data-action="set-dashboard-cost-group"'],
  ["dashboard cost report contract", appSource, "cost_report"],
  ["dashboard indexed query filters", appSource, "function renderDashboardFilters"],
  ["dashboard time filter", appSource, 'data-field="dashboard.windowHours"'],
  ["dashboard status filter", appSource, 'data-field="dashboard.status"'],
  ["dashboard dynamic activity title", appSource, "function formatDashboardActivityTitle"],
  ["dashboard previous period toggle", appSource, 'data-field="dashboard.comparePrevious"'],
  ["trusted identity API", appSource, 'request("/api/auth/me")'],
  ["workspace selection action", settingsPanelViewSource, 'data-action="select-security-workspace"'],
  ["workspace member role action", settingsPanelViewSource, 'data-action="set-security-member-role"'],
  ["security audit API", appSource, 'request("/api/audit-events?limit=50")'],
  ["security audit chain state", appSource, "auditChainVerified"],
  ["workspace security refresh reload", appSource, "async function refreshStudioSecurityAndWorkspace"],
  ["workspace security scoped reset", appSource, "function resetWorkspaceScopedState"],
  ["registry governance loader", appSource, "async function loadGovernance"],
  ["provider connection loader", appSource, 'request("/api/registry/provider-connections")'],
  ["provider connection renderer", appSource, "function renderProviderConnectionManager"],
  ["provider connection modal", appSource, "function renderProviderConnectionModal"],
  ["first-run setup modal", appSource, "function renderStudioSetupModal"],
  ["setup environment runner", appSource, "async function runSetupEnvironmentChecks"],
  ["setup default agent creation", appSource, 'agent_id: "default-agent"'],
  ["setup save and verify copy", appSource, "Save & verify"],
  ["setup existing connection selector", appSource, 'data-field="setup.connectionId"'],
  ["setup registry hydration", appSource, "syncSetupConnectionFromRegistry"],
  ["setup entry action", appSource, 'data-action="open-studio-setup"'],
  ["provider multi-model editor", appSource, 'data-action="add-provider-model"'],
  ["provider API key input", appSource, 'data-field="connection.apiKey"'],
  ["provider connection save action", appSource, 'data-action="save-provider-connection"'],
  ["provider connection test action", appSource, 'data-action="test-provider-connection"'],
  ["provider connection test API", appSource, "/test`"],
  ["provider connection reference inspection", appSource, "loadProviderConnectionReferences"],
  ["provider connection binding migration", appSource, "migrateProviderConnectionReferences"],
  ["provider migration target readiness", appSource, 'connection.verification?.status === "verified"'],
  ["provider connection permanent deletion", appSource, "deleteProviderConnectionPermanently"],
  ["provider connection visible delete entry", appSource, 'data-action="open-provider-connection-removal"'],
  ["provider connection active delete guidance", providerRemovalViewSource, "Disable and review references"],
  ["provider connection removal review", providerRemovalViewSource, 'data-action="inspect-provider-connection-references"'],
  ["provider connection deletion confirmation", providerRemovalViewSource, 'data-action="confirm-delete-provider-connection"'],
  ["provider connection removal panel", styleSource, ".provider-removal-panel"],
  ["Agent V2 provider connection binding", agentEditorSource, 'data-field="agentDefinition.connectionId"'],
  ["registry section tabs", appSource, 'data-action="select-registry-section"'],
  ["registry section state", appSource, 'registrySection: "connections"'],
  ["registry governance renderer", appSource, "function renderGovernancePanel"],
  ["registry governance proposal", appSource, "async function submitGovernanceProposal"],
  ["registry governance approval", appSource, 'data-action="approve-governance-change"'],
  ["registry governance apply", appSource, 'data-action="apply-governance-change"'],
  ["dashboard comparison renderer", appSource, "function renderDashboardComparison"],
  ["dashboard retention metadata", appSource, "observability?.retention"],
  ["runtime worker capacity formatter", appSource, "function formatRuntimeCapacityValue"],
  ["runtime worker queue timeout formatter", appSource, "function formatRuntimeQueueTimeout"],
  ["runtime worker capacity projection", appSource, "runtime?.node_provisioner?.capacity"],
  ["workspace selected run helper", appSource, "function getWorkspaceSelectedRunId"],
  ["session run selector query", appSource, "?run_id=${encodeURIComponent(selectedRunId)}"],
  ["workspace run url param", appSource, 'params.set("run", getWorkspaceSelectedRunId(state.workspaceDetail))'],
  ["workspace run location restore", appSource, "function getLocationRunId"],
  ["studio location hydration call", appSource, "hydrateStudioLocationState();"],
  ["studio location session restore call", appSource, "restoreWorkspaceSessionFromLocation();"],
  ["workspace url state guard", appSource, "function shouldPersistWorkspaceLocationState"],
  ["workspace location session restore", appSource, "function restoreWorkspaceSessionFromLocation"],
  ["workspace drilldown reset", appSource, "function resetWorkspaceDrilldownState"],
  ["workspace session change preparation", appSource, "function prepareWorkspaceSessionChange"],
  ["task switch clears transient notice", appSource, "// Transient success copy belongs to the task that produced it."],
  ["task switch request cancellation", appSource, "workspaceLoadController.abort()"],
  ["task workspace short-lived cache", appSource, "SESSION_WORKSPACE_CACHE_TTL_MS"],
  ["task workspace scoped renderer", appSource, "function renderTaskWorkspaceSurface"],
  ["mission inventory task detail refresh", appSource, "if (isWorkspaceSurfaceNav()) {\n    render();\n    return;\n  }"],
  ["task workspace progressive hydration", appSource, "function hydrateSessionWorkspaceSecondary"],
  ["task switch render metrics", appSource, "data-my-mate-performance"],
  ["workspace restored focus resolver", appSource, "function getWorkspaceFocusForLocationState"],
  ["workspace restored focus queue", appSource, "function queueRestoredWorkspaceFocusFromLocation"],
  ["workspace selection url type", appSource, 'params.set("ws", selection.type)'],
  ["workspace selection url key", appSource, 'params.set("wsk", selection.key)'],
  ["workspace feed filter url", appSource, 'params.set("wf", feedFilter)'],
  ["workspace feed expanded url", appSource, 'params.set("wfe", "1")'],
  ["mission workspace contract version helper", appSource, "function hasVersionedMissionWorkspaceSnapshot"],
  ["mission workspace contract spec reader delegation", appSource, "return readMissionSpec(detail);"],
  ["mission workspace contract projection guard", missionProjectionSource, "if (hasVersionedMissionWorkspaceSnapshot(snapshot))"],
  ["mission workspace contract version model", appSource, "workspaceContractVersion"],
  ["mission workspace contract sections", appSource, "const workspaceSections = Array.isArray(snapshot?.workspaceSections) ? snapshot.workspaceSections : []"],
  ["mission workspace objective section rank", appSource, "objective: 0"],
  ["mission workspace route section rank", appSource, "route: 1"],
  ["mission workspace work packages section rank", appSource, "work_packages: 2"],
  ["mission workspace pending decisions section rank", appSource, "pending_decisions: 5"],
  ["mission workspace execution summary section rank", appSource, "execution_summary: 6"],
  ["mission workspace evidence summary section rank", appSource, "evidence_summary: 7"],
  ["mission work package output keys", appSource, "pipeline.outputKeys"],
  ["mission work package next action", appSource, "pipeline.nextActionLabel"],
  ["mission checkpoint type", appSource, "checkpoint.type"],
  ["mission checkpoint related outputs", appSource, "checkpoint.relatedOutputKeys"],
  ["mission output current action", appSource, "output.currentActionLabel"],
  ["mission output latest artifact", appSource, "output.latestArtifactMessageId"],
  ["mission output history", appSource, "output.history"],
  ["mission conversation rail contract", appSource, "snapshot?.conversationRail"],
  ["mission evidence summary contract", appSource, "snapshot?.evidenceSummary"],
  ["mission raw card policy contract", appSource, "snapshot?.rawCardPolicy"],
  ["mission raw cards collapsed", appSource, "feed.rawCardPolicy.defaultState"],
  ["mission workspace view model", appSource, "function buildMissionWorkspaceViewModel"],
  ["mission evidence bundle", appSource, "function buildMissionEvidenceBundle"],
  ["mission surface evidence", appSource, "function buildMissionSurfaceEvidence"],
  ["mission artifact run evidence", appSource, "function buildMissionArtifactRunEvidence"],
  ["mission artifact entry", appSource, "function buildMissionArtifactEntry"],
  ["mission artifact feed key", appSource, "function getArtifactWorkspaceFeedKey"],
  ["mission feed pinned target", appSource, "function limitWorkspaceFeedItems"],
  ["mission output history artifact resolver", appSource, "function findWorkspaceOutputHistoryKeyByArtifactKey"],
  ["mission rail empty callout", appSource, "function renderRailEmptyCallout"],
  ["mission inspector selection hint", appSource, "function renderMissionInspectorSelectionHint"],
  ["mission artifact level diff", appSource, "artifactMimeType"],
  ["mission workspace surfaces", appSource, "function renderMissionWorkspaceSectionGrid"],
  ["mission delivery trace", appSource, "function renderMissionDeliveryTracePanel"],
  ["mission output history", appSource, "function renderMissionOutputHistoryPanel"],
  ["mission rail view model", appSource, "function buildDesktopRailViewModel"],
  ["mission feed rail model", appSource, "function buildWorkspaceFeedRailModel"],
  ["mission selected checkpoint rail model", appSource, "function buildSelectedCheckpointRailModel"],
  ["mission selected checkpoint targets", appSource, "function buildSelectedCheckpointTargets"],
  ["mission selected output rail model", appSource, "function buildSelectedOutputRailModel"],
  ["mission checkpoint drilldown action", appSource, 'data-action="select-checkpoint"'],
  ["mission checkpoint target jump", appSource, 'data-action="jump-checkpoint-target"'],
  ["mission output artifact jump", appSource, 'data-action="jump-output-artifact"'],
  ["mission output history jump target", appSource, "data-output-history-key"],
  ["mission workspace support strip", appSource, "function renderMissionWorkspaceSupport"],
  ["mission support proposal trace", appSource, "renderProposalTracePanel(detail)"],
  ["Sub Agent parent navigation rail", appSource, 'task-conversation-rail ${options.center ? "task-conversation-center" : ""} ${parentTaskId ? "has-parent-task" : ""}'],
  ["Sub Agent parent navigation layout", styleSource, ".task-conversation-rail.has-parent-task"],
  ["Sub Agent readable conversation", appSource, "function renderSubAgentTaskConversation"],
  ["Sub Agent protocol prompt filter", agentConversationPresenterSource, "isAgentProtocolPrompt"],
  ["Sub Agent structured result presenter", agentConversationPresenterSource, "parseAgentStructuredResult"],
  ["mission execution queue focus", executionQueueViewSource, 'data-workspace-focus="execution-queue"'],
  ["mission workspace feed focus", appSource, 'data-workspace-focus="workspace-feed"'],
  ["workspace feed filter action", appSource, 'data-action="set-workspace-feed-filter"'],
  ["orchestrator renderer", appSource, "function renderOrchestratorWorkbench"],
  ["orchestrator send action", appSource, 'data-action="orchestrator-send-message"'],
  ["orchestrator composer clears after send", appSource, 'state.planner.intent = ""'],
  ["task workspace split layout", appSource, "task-workspace-grid"],
  ["task workboard surface", taskResultsSource, "task-workboard-panel"],
  ["task conversation right rail", appSource, "task-conversation-rail"],
  ["task conversation unified scroll surface", appSource, "task-conversation-scroll"],
  ["task conversation scroll styles", styleSource, ".task-conversation-scroll"],
  ["task conversation visibility control", appSource, 'data-action="hide-task-conversation"'],
  ["task conversation Session ID copy action", appSource, 'data-action="copy-session-id"'],
  ["task conversation Session ID clipboard helper", appSource, "async function copySessionId"],
  ["task conversation Session ID clipboard fallback", appSource, 'document.execCommand("copy")'],
  ["task conversation WebSocket transport", appSource, "sendConversationSocketTurn"],
  ["task conversation streaming delta", appSource, 'payload.type === "conversation.delta"'],
  ["task conversation plain message composer", appSource, 'aria-label="Message My Mate"'],
  ["task scroll preservation", appSource, "captureTaskWorkspaceScroll"],
  ["session stream alert debounce", appSource, "sessionStreamErrorTimer"],
  ["session stream unchanged snapshot guard", appSource, "getWorkspaceRenderSignature"],
  ["provider-backed conversation evidence", appSource, 'conversationMessageContent(message).response_source === "provider"'],
  ["new task invalidates stale workspace loads", appSource, "workspaceLoadSeq += 1;\n  closeSessionStream();\n  resetWorkspaceDrilldownState();"],
  ["session stream rejects stale events", appSource, "const isCurrentStream = () =>"],
  ["conversation model source badge", styleSource, ".conversation-source"],
  ["completed runs are not labelled live", appSource, '`${formatWorkspaceLabel(runStatus)} run`'],
  ["conversation excludes structural cards", appSource, 'message.role === "user" || message.role === "orchestrator"'],
  ["runtime label follows dispatcher", appSource, "function getRuntimeExecutionLabel"],
  ["runtime overlay follows component state", runtimeViewSource, 'const overlayClass = ui.overlayOpen ? " runtime-graph-overlay" : ""'],
  ["runtime overlay has component positioning", styleSource, ".runtime-graph-overlay {\n  position: fixed;"],
  ["orchestrator command", commandPaletteModelSource, "nav:orchestrator"],
  ["durable proposal state", appSource, "activeProposal"],
  ["durable proposal API", appSource, "/dag-proposals"],
  ["durable proposal create action", appSource, 'data-action="create-dag-proposal"'],
  ["durable proposal confirm identity", appSource, 'data-proposal-id="${escapeHtml(activeProposal.proposal_id)}"'],
  ["durable proposal confirm dispatch identity", appSource, "button.dataset.proposalId"],
  ["proposal run launch", appSource, "launchConfirmedProposalRun"],
  ["patch graph review panel", appSource, "function renderPatchGraphReviewPanel"],
  ["patch graph review focus", appSource, 'data-workspace-focus="patch-graph"'],
  ["authoring graph model", appSource, "function buildAuthoringGraphModel"],
  ["authoring graph canvas", appSource, "function renderAuthoringGraphCanvas"],
  ["authoring graph node selection", appSource, 'data-action="select-authoring-node"'],
  ["authoring graph edge selection", appSource, 'data-action="select-authoring-edge"'],
  ["authoring graph drag", appSource, 'document.addEventListener("pointermove"'],
  ["authoring graph ports", appSource, 'data-action="authoring-port-out"'],
  ["authoring graph undo", appSource, "undoAuthoringGraph"],
  ["authoring graph patch preview", appSource, "buildGraphPatchPreview"],
  ["route compare diff browser", appSource, "function buildRouteCompareDiffBrowser"],
  ["route compare refresh action", appSource, 'data-action="refresh-route-compare"'],
  ["route compare history picker", appSource, 'data-action="pick-route-compare-history"'],
  ["planner recommendation coverage evidence", appSource, "coverage_domains"],
  ["planner recommendation coverage copy", appSource, "Coverage fill:"],
  ["command palette styles", styleSource, ".command-palette"],
  ["patch graph review styles", styleSource, ".patch-graph-review-panel"],
  ["authoring graph canvas styles", styleSource, ".authoring-graph-canvas"],
  ["authoring graph selection styles", styleSource, ".authoring-form-selected"],
  ["route compare browser styles", styleSource, ".route-compare-browser-grid"],
  ["route compare graph styles", styleSource, ".route-compare-graph-canvas"],
  ["attachment styles", styleSource, ".attachment-context-panel"],
  ["attachment drop styles", styleSource, ".attachment-drop-zone"],
  ["workspace context browser styles", styleSource, ".attachment-browser"],
  ["desktop workspace browser styles", styleSource, ".desktop-local-browser"],
  ["orchestrator styles", styleSource, ".orchestrator-workbench"],
  ["task workspace split styles", styleSource, ".task-workspace-grid"],
  ["task workspace bounded rail resize", appSource, "clampTaskRailWidth(state.ui.taskRailWidth)"],
  ["task workspace rail resize handle", styleSource, ".task-workspace-rail-resize-handle"],
  ["Preview rail core toolbar grid", styleSource, "grid-template-columns: 32px auto minmax(0, 1fr) repeat(3, 32px);"],
  ["expanded Preview toolbar grid", styleSource, ".task-preview-surface.is-expanded .task-preview-toolbar"],
  ["Preview shared toolbar in browser surfaces", browserWorkspaceSource, '${renderBrowserToolbar(preview)}'],
  ["task Preview modal occlusion guard", browserWorkspaceSource, "PREVIEW_BLOCKING_OVERLAY_SELECTOR"],
  ["task workboard styles", styleSource, ".task-workboard-panel"],
  ["task conversation rail styles", styleSource, ".task-conversation-rail"],
  ["task conversation hidden scrollbar", styleSource, "scrollbar-width: none"],
  ["runtime overlay styles", styleSource, ".runtime-inspector-overlay {"],
  ["shared DAG layout", layoutSource, "export function buildDagLayout"],
  ["shared DAG barycenter", layoutSource, "sortColumnByBarycenter"],
  ["runtime graph model", runtimeModelSource, "export function buildRuntimeGraphModel"],
  ["runtime graph neighbor navigation", runtimeModelSource, "export function findRuntimeNeighbor"],
  ["runtime graph primary view", runtimeViewSource, "export function renderRuntimeGraphView"],
  ["runtime graph node drawer", runtimeViewSource, "renderRuntimeNodeDrawer"],
  ["runtime trace API", appSource, "/trace?limit=500"],
  ["runtime supervision cursor", appSource, "/supervise?${query}"],
  ["runtime node URL state", appSource, 'params.set("node", state.ui.runtimeNodeRunId)'],
  ["runtime graph V2 styles", styleSource, ".runtime-graph-v2"],
  ["runtime graph drawer styles", styleSource, ".runtime-node-drawer"],
  ["runtime graph mobile fallback", styleSource, ".runtime-graph-list-fallback"],
  ["dashboard panel styles", styleSource, ".dashboard-panel"],
  ["dashboard summary line styles", styleSource, ".dashboard-summary-lines"],
  ["dashboard filter styles", styleSource, ".dashboard-toolbar"],
  ["dashboard comparison styles", styleSource, ".dashboard-comparison-strip"],
  ["workspace security styles", styleSource, ".security-member-row"],
  ["registry governance styles", styleSource, ".governance-workbench"],
  ["provider connection styles", styleSource, ".provider-modal-backdrop"],
  ["first-run setup styles", styleSource, ".setup-modal-backdrop"],
  ["setup environment styles", styleSource, ".setup-environment-card"],
  ["registry section tab styles", styleSource, ".registry-section-tabs"],
  ["provider connection status layout", styleSource, ".provider-connection-status"],
  ["mission workspace support styles", styleSource, ".mission-support-panel"],
  ["mission delivery trace styles", styleSource, ".mission-delivery-trace-panel"],
  ["mission output history styles", styleSource, ".mission-output-history-panel"],
  ["mission rail empty callout styles", styleSource, ".rail-empty-callout"],
  ["workspace feed filter styles", styleSource, ".rail-feed-filter"],
  ["workspace focus styles", styleSource, ".workspace-focus-highlight"],
];

if (appSource.includes('state.activeNav === "sessions" ? loadSessions(false)')) {
  console.error("Workspace task startup must not gate Session hydration on the legacy Sessions navigation.");
  process.exit(1);
}

if (appSource.includes("function renderTaskProjectWorkspace")) {
  console.error("Per-task Project configuration must not return to the primary task workboard.");
  process.exit(1);
}

for (const marker of [
  "function renderTaskActivityTimeline",
  "function renderTaskWorkflowInspectionModal",
  "async function loadTaskTimelineDetails",
  "async function openTaskWorkflowInspection",
]) {
  if (appSource.includes(marker)) {
    console.error(`Task Activity feature logic must remain outside app.js (${marker}).`);
    process.exit(1);
  }
}

for (const marker of [
  "function renderAgentDelegationConversationModal",
  "function renderAgentDelegationLiveSurface",
  "async function loadAgentDelegationInspection",
  "function openAgentEventStream",
]) {
  if (appSource.includes(marker)) {
    console.error(`Agent inspection feature logic must remain outside app.js (${marker}).`);
    process.exit(1);
  }
}

for (const marker of [
  "function renderWorkspaceDiffPreviewModal",
  "function renderWorkspaceChangeReview",
  "async function openWorkspaceDiffPreview",
  "async function resolveWorkspaceChangeSet",
  "async function loadWorkspaceChangeArtifactPreview",
]) {
  if (appSource.includes(marker)) {
    console.error(`Workspace review feature logic must remain outside app.js (${marker}).`);
    process.exit(1);
  }
}

const workspaceTreeStart = appSource.indexOf("function renderDesktopWorkspaceTree()");
const workspaceTreeEnd = appSource.indexOf("function renderOrchestratorSidebarContent", workspaceTreeStart);
const workspaceTreeSource = appSource.slice(workspaceTreeStart, workspaceTreeEnd);
if (workspaceTreeStart < 0 || workspaceTreeEnd < 0 || workspaceTreeSource.includes("renderWorkspaceCreator()")) {
  console.error("Workspace creation must remain a global modal and must not expand inside the sidebar tree.");
  process.exit(1);
}

const productSettingsStart = appSource.indexOf("function renderProductSettingsPanel");
const productSettingsEnd = appSource.indexOf("function renderDesktopCenter", productSettingsStart);
const productSettingsSource = appSource.slice(productSettingsStart, productSettingsEnd);
if (
  productSettingsStart < 0 ||
  productSettingsEnd < 0 ||
  productSettingsSource.includes("renderDesktopWorkspaceBrowser()") ||
  productSettingsSource.includes("Workspace details") ||
  productSettingsSource.includes("Local workspace")
) {
  console.error("Workspace selection and folder configuration belong in the sidebar, not Settings.");
  process.exit(1);
}

const taskMoveStart = appSource.indexOf("async function moveTaskToDesktopProject");
const taskMoveEnd = appSource.indexOf("async function archiveDesktopProject", taskMoveStart);
const taskMoveSource = appSource.slice(taskMoveStart, taskMoveEnd);
const taskMoveForbiddenWork = [
  "loadSessionWorkspace(",
  "loadMissions(",
  "loadSessions(",
  "desktopHost.workspace.projects",
  "desktopHost.workspace.get",
  "\n  render();",
];
if (
  taskMoveStart < 0 ||
  taskMoveEnd < 0 ||
  taskMoveForbiddenWork.some((marker) => taskMoveSource.includes(marker))
) {
  console.error("Task reassignment must not reload Session data or trigger a full Studio render.");
  process.exit(1);
}

if (appSource.includes("toggle-advanced-navigation") || styleSource.includes(".desktop-nav-toggle")) {
  console.error("Grouped navigation must use the Task / Build / Operate / Admin tab control, not a disclosure toggle.");
  process.exit(1);
}

if (
  !styleSource.includes(".workspace-modal-backdrop") ||
  !styleSource.includes("width: min(520px, 100%)") ||
  !styleSource.includes(".workspace-tree-project.is-drop-target")
) {
  console.error("Workspace modal sizing and drag target feedback styles are required.");
  process.exit(1);
}

for (const [label, source, marker] of smokeMarkers) {
  if (!source.includes(marker)) {
    console.error(`Studio smoke check failed: missing ${label} marker (${marker}).`);
    process.exit(1);
  }
}

if (appSource.includes("Use as target") || appSource.includes("target_artifact_id")) {
  console.error("Studio smoke check failed: file mutation targets must be resolved automatically.");
  process.exit(1);
}

const retiredAgentSurfaceMarkers = [
  "/api/registry/agent-profiles",
  "/api/orchestrator-profiles",
  'data-field="agent.openclawAgentId"',
  'data-field="node.agent_profile"',
  'data-field="proposal.agent_profile"',
  "function renderLegacyAgentHostingPanel",
  "loadOrchestratorProfiles",
];
for (const marker of retiredAgentSurfaceMarkers) {
  if (appSource.includes(marker) || agentEditorSource.includes(marker)) {
    console.error(`Studio smoke check failed: retired Agent surface returned (${marker}).`);
    process.exit(1);
  }
}

const workspaceRendererStart = appSource.indexOf("function renderMissionWorkspace()");
const surfacesRenderIndex = appSource.indexOf("${renderMissionWorkspaceSectionGrid(model.workspaceSections)}", workspaceRendererStart);
const contextStripIndex = appSource.indexOf('<div class="mission-context-strip">', workspaceRendererStart);

if (workspaceRendererStart < 0 || surfacesRenderIndex < 0 || contextStripIndex < 0) {
  console.error("Studio smoke check failed: missing mission workspace first-screen structure.");
  process.exit(1);
}

if (surfacesRenderIndex > contextStripIndex) {
  console.error("Studio smoke check failed: workspace surfaces must render before the context strip.");
  process.exit(1);
}

const autonomySaveStart = appSource.indexOf("async function saveProductAutonomyMode");
const autonomySaveEnd = appSource.indexOf("async function loadGovernance", autonomySaveStart);
const autonomySaveSource = appSource.slice(autonomySaveStart, autonomySaveEnd);
if (autonomySaveStart < 0 || autonomySaveEnd < 0 || autonomySaveSource.includes("/autopilot")) {
  console.error("Studio smoke check failed: global autonomy settings must not mutate a selected Session controller.");
  process.exit(1);
}

const agentRunGridStart = appSource.indexOf("function renderAgentRunGrid()");
const agentRunGridEnd = appSource.indexOf("function renderAgentHostingPanel", agentRunGridStart);
const agentRunGridSource = appSource.slice(agentRunGridStart, agentRunGridEnd);
if (
  agentRunGridStart < 0 ||
  agentRunGridEnd < 0 ||
  !agentRunGridSource.includes("formatWorkspaceTimestamp(run.updated_at)") ||
  agentRunGridSource.includes("formatTimestamp(")
) {
  console.error("Studio smoke check failed: Agent run comparison must use the shared workspace timestamp formatter.");
  process.exit(1);
}

const runtimeLayoutCheck = spawnSync(process.execPath, ["scripts/runtime-graph-visual-check.mjs", "--layout-only"], {
  stdio: "inherit",
});
if (runtimeLayoutCheck.status !== 0) {
  process.exit(runtimeLayoutCheck.status || 1);
}

console.log("Studio syntax and interaction smoke checks passed.");
