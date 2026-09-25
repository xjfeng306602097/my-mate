# Secondary Surface Migration Notes

## Intent

Use `show-me-uiux-direction.html` as the interaction baseline for product pages outside the Task conversation. The shared rule is: a person should first see the current state, the one action that changes it, and the linked Task. Audit identifiers, raw event payloads, diagnostics, and low-frequency configuration belong behind a disclosure.

This document intentionally does not change persistence, API calls, Provider configuration, Skill policy, or Memory policy. It identifies the renderer seams in `apps/studio/src/app.js` so the remaining pages can be migrated without changing their contracts.

## Completed Independent Surfaces

`agent-inspection-view.js` now uses the same detail-drawer hierarchy as the prototype:

- The header identifies the Agent and selected model as context rather than a slash-delimited technical line.
- The current state and objective appear before transcript, tools, and raw inputs.
- Outputs have a dedicated heading and artifact count; commands remain accessible through native `details` controls.
- Existing `open-agent-delegation-task`, tab selection, close, retry, gate resolution, artifact and diff actions are unchanged.

`task-activity-view.js` now presents one workflow progress card with a bounded progress bar, active/waiting/recovery counts, status badges on each step, and a collapsed technical record. Existing Agent drill-down, gates, attempts, child workflow labels, retry, close, focus restore, and keyboard tab semantics remain unchanged.

Feature styles live in `src/styles/task-activity.css`, `task-composer.css`, and `workspace-review.css`. They use the common tokens `--color-canvas`, `--color-surface`, `--color-text`, `--color-text-muted`, `--color-border`, `--color-primary`, `--color-primary-soft`, `--radius-panel`, and `--radius-control` with local fallbacks.

## Inbox

Target function: `renderInboxWorkspace`.

Keep the existing `product-surface inbox-surface` and all action names. Replace the current undifferentiated `inbox-list` stack with three visual groups, in this order:

1. `Needs your decision`: approvals, human input, and Memory candidate actions. Keep `approve-*`, `reject-*`, and `open-inbox-task` buttons. Each row should show the related Task title and a concise impact sentence.
2. `Review delivered work`: `renderWorkspaceReviewSurface()` and unread notifications that contain an output or change set. Keep `open-notification-task`, `read-notification`, and `dismiss-notification`.
3. `Other notices`: supervision alerts and informational notifications, after action-required rows.

Use a `summary` disclosure for multiple low-severity notices. The empty state and count badge already match the prototype intent and should remain the leading state. Do not fabricate a Task relation when `session_id` is absent; render the existing unavailable badge.

## Memory

Target function: `renderMemoryWorkspace` and `renderMemoryOnboarding`.

Keep the visible Memory list, filters, search, candidate review, export/import, backup, and save actions. The current function mixes everyday review with retrieval diagnostics and complete model/retention configuration. Recompose it into:

1. A header with Memory health and a single primary `Review candidates`/`Save settings` action based on the active substate.
2. A normal `Memory records` list with filters, scoped search, and candidate decisions.
3. `details` blocks for `Retrieval diagnostics`, `Import and export`, `Backups`, and `Advanced settings`.

Move none of these fields to a new API. Keep every `data-field="memory.*"` and `data-action` unchanged, including `approve-memory-candidate`, `reject-memory-candidate`, `search-memory`, `save-memory-settings`, `import-memory`, backup verification and restore. Candidate approval should retain its direct link back to the related Task when one exists.

## Agent Catalog And Workflow Activity

Target functions: `renderAgentHostingPanel`, `renderAgentCatalog`, `renderAgentRuns`, `renderAgentRunGrid`, and `renderAgentOrchestrationDesign`.

The page already has the correct tab primitive. Make the page header task-oriented:

- `Catalog`: one leading `Create Agent` control, compact description, active/count state; place low-frequency hosting/deployment information in `details`.
- `Activity`: display the selected run state, blocked decision, and `Open Task` action before the run grid. Keep `switch-agent-tab`, `design-agent-dag`, `refresh-agent-orchestration`, and every existing row action.
- `Compare`: retain its grid but make result state and missing evidence visible before numeric metadata. Long IDs, timestamps, budgets and retries move into row `details`.
- `Design workflow`: retain all graph controls and validation. Only the user-facing title/objective/next action should be visible by default. Edges, node IDs and execution fields stay in the current advanced inspector.

The independent Agent and Workflow drawers already implement the desired status-card and technical-disclosure pattern, so their classes (`prototype-secondary-surface`, `agent-panel-heading`, `task-workflow-progress-bar`, `task-workflow-technical-record`) are reusable here rather than creating another visual language.

## Settings

Target functions: `renderProductSettingsPanel` and `renderSettingsPanel`.

Keep all configuration surfaces and action names. The settings hierarchy should follow the prototype dialog categories:

- `Models and connections`: Providers, model defaults and connection tests.
- `Agents and capabilities`: Agent policy, Skills, plugins and tool permissions.
- `Workspace and runtime`: desktop services, Worker setup, project/runtime configuration.
- `Records and diagnostics`: logs, usage, backups, registry and security audit.

`renderSettingsPanel` is operational and should begin with an explicit runtime state plus its existing `Refresh`, `Restart services`, and `Prepare Workers` actions. Identity and Workspace remains a separate security group. Destructive controls such as clearing a token stay visually distinct and never move into a collapsed panel that hides scope or consequence.

Each group should use a normal page section, not a card nested inside another card. Use `details` only for diagnostics, service image references, audit event payloads, and advanced runtime fields. Continue exposing validation and current state next to the input that controls it.

## Review Checklist

- Tab controls retain `role=tab`, `aria-controls`, selected state and arrow-key behavior.
- Every existing `data-action` and `data-field` remains present in the resulting markup.
- The primary action stays visible without expanding technical details.
- Task-linked action states retain their session/run/change-set identity.
- Mobile layouts stack actions without truncating state or button labels.

## 2026-09-17 Closure Audit

Scope reviewed: `apps/studio/src/styles/desktop-theme.css`, `apps/studio/src/styles/secondary-surfaces.css`, feature layers for Task activity, composer, and workspace review, the stylesheet order in `apps/studio/index.html`, `apps/desktop/electron/startup.css`, and the independent Agent and workflow inspection renderers.

No blocking visual integration issue was found in this source audit:

- `desktop-theme.css` is last in `index.html`, after the legacy sheet and feature layers, so its shared shell, navigation, Task, and overlay rules intentionally win without relying on import timing.
- The command palette layer uses `--z-modal` while the compact Task rail uses a lower mobile layer; a visible command palette therefore remains actionable above the rail.
- The startup window remains isolated from Studio selectors and uses the same canvas, surface, typography, status-color, and reduced-motion conventions.
- Secondary surfaces use semantic classes for ordinary product headings, advanced headers, and technical disclosures. Diagnostic data remains behind native `details`; normal state and actions remain in the initial view.

Verification completed for this migration:

- `npm run check` in `apps/studio`: 470 passed, 0 failed. The final log is `apps/studio/output/studio-tests-20260917-prototype-migration.log`.
- `node --check apps/studio/src/app.js` passed.
- `git diff --check` found no whitespace errors; Git reported only the pre-existing CRLF normalization warning for `services/control-plane/src/conversation-provider.ts`.
- `node scripts/studio-browser-real-e2e.mjs` exercised the real Studio renderer against an isolated Control Plane fixture. It created a Task, approved a human gate, retried a failed DAG, cancelled a DAG, restarted the fixture, and verified the persisted UI state. It also found no overflowing button labels at 1440x960 or 390x844. Screenshots and evidence are in `output/studio-browser-real-e2e/2026-09-17T13-44-42-377Z/`.

Limits of this evidence:

- This audit does not validate production Provider credentials, Skill or Memory policy, or runtime-worker behavior.
- The browser E2E covers the Studio renderer and product routes; it does not replace a final native Electron-window pass at the target display scale, including startup transitions.
- No renderer change adds an API call, stores a preference, or changes Provider, Skill, or Memory configuration.
