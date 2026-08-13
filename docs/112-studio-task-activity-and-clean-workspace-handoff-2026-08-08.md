# Studio Task Activity and Clean Workspace Handoff

Date: 2026-08-08 13:32 Asia/Shanghai

## Objective

Continue the Studio task workspace UX work without losing the completed changes or repopulating the task inventory.

The user requested:

1. Replace the oversized mixed-content Task activity presentation with a focused DAG workflow view.
2. Keep Main Agent replies visible in the task conversation.
3. Show Main Agent commands and tools as a chronological waterfall while work is running.
4. Let each DAG node open its Agent conversation, process events, commands, tools, and outputs.
5. Add a direct `Task activity` entry in the Conversation header action area.
6. Permanently clear all Workspace Tasks and Unassigned tasks.

## Completed UI Behavior

### Conversation header entry

- A fixed `Task activity` button now appears beside Search, Session ID, and message count.
- The button includes the completed/total step count when a run book exists.
- The button always opens the task rail on the Workflow tab.
- At narrow widths the control collapses to its icon to avoid displacing local Conversation controls.

Primary implementation:

- `apps/studio/src/app.js:19704` - `renderTaskActivityHeaderEntry`
- `apps/studio/src/app.js:20328` - entry placement in `renderTaskConversationRail`
- `apps/studio/src/styles.css` - `.task-activity-header-entry` styles

### Task activity drawer

- The drawer title is now `Task activity`.
- Its subtitle is `Assigned tasks, workflow, and outputs`.
- Tabs remain `Workflow`, `Outputs`, and `Preview`.
- Workflow displays topological levels, parallel branches, joins, the Human Gate, Reviewer, and End node.
- Nodes show the assigned Agent, dependency schedule, and current status.
- Clicking a node opens its Agent drawer with `Conversation` selected by default.
- The Agent drawer exposes only `Conversation` and `Outputs`; Process is part of Conversation.
- Process includes provider-visible Agent narrative updates reconstructed from `agent.message.delta`, interleaved with lifecycle and tool events.
- Reviewer protocol JSON remains restricted to the result/evidence surface; private model chain-of-thought is not available from the provider stream and is not exposed.
- Conversation and Process are separated: Conversation keeps readable exchanges and durable replies, while Process owns progress updates, commands, tools, and lifecycle records.

Primary implementation:

- `apps/studio/src/task-workspace-model.js:286` - `buildTaskWorkflowGraph`
- `apps/studio/src/app.js:20073` - `renderAgentConversationPanel`
- `apps/studio/src/app.js:20048` - `renderAgentActivityTimeline`
- `apps/studio/src/app.js:21191` - `renderTaskWorkspaceRail`

### Main Agent visibility and command waterfall

- Assistant replies remain visible even when durable Agent delegations exist.
- `agent_activity` entries are no longer filtered out merely because delegations exist.
- DAG state transitions appear as compact `My Mate` workflow updates in the main Conversation.
- Live Main Agent tool events preserve arrival order and render as individually visible waterfall steps.
- Completed turns remain collapsible behind their step-count summary.
- The main Conversation now also renders an aggregated `Workflow progress` card strip.
- Cards are projected from the current DAG snapshot, so a queued node can appear before its first durable activity event.
- Agent cards use a stable `dag_id:node_id` identity, show Agent/model/status, and open the corresponding child Conversation when a run exists.
- Direct Single-agent streaming gets a non-clickable `Main Agent` progress card alongside the live command waterfall.

Primary implementation:

- `apps/studio/src/conversation-timeline-model.js:359` - `buildConversationTurnTimeline`
- `apps/studio/src/app.js:19113` - `renderConversationTurnTimelineBlock`
- `apps/studio/src/app.js:19056` - `renderConversationExecutionCards`
- `apps/studio/src/task-workspace-model.js:332` - `buildConversationExecutionCards`

### DAG execution coverage

The Control Plane keeps graph routing and loops separate:

- Graph execution is acyclic and dependency-driven. Linear pipelines use ordinary `depends_on`; parallel collection uses fanout/foreach plus combine/join; false conditions and unsatisfied dependencies become durable skipped nodes.
- Reviewer nodes consume upstream evidence and can reject, request rework, retry, or wait for a human decision before downstream work advances.
- Controlled loops are explicit `repeat_until` or `review_loop` nodes. They cannot create graph back-edges and require bounded iterations, tokens, cost, runtime, tool rounds, no-progress, repeated-call, serial concurrency, idempotent side effects, and a Human Gate on limit.
- Recovery paths cover provider configuration, workspace authorization/runtime, pause/resume, cancellation, retry exhaustion, dependency failure routing, and corrupted evidence. These states remain waiting/failed/cancelled rather than being promoted to success.

Existing Control Plane tests cover the four requested patterns and these abnormal cases in `services/control-plane/test/agent-orchestration.test.ts`, `agent-dag-routing.test.ts`, and `agent-dag-controlled-loop.test.ts`.

### Navigation regression fixed

An incremental transition from New Task to an existing Task could leave both `task-shell-home` and `task-shell-active` on the shell. The home class hid the topbar and made the only existing activity entry inaccessible.

- `apps/studio/src/app.js:22325` removes `task-shell-home` when the task workspace activates.

## Verification Completed

The following passed after the final Task activity entry change:

```powershell
npm --prefix apps/studio run check
git diff --check -- apps/studio/src/app.js apps/studio/src/styles.css apps/studio/src/task-workspace-model.js apps/studio/src/conversation-timeline-model.js apps/studio/test/task-primary-path-simplification.test.mjs apps/studio/test/task-workspace-rail-ui.test.mjs apps/studio/test/task-workspace-model.test.mjs apps/studio/test/conversation-timeline-model.test.mjs apps/studio/test/conversation-timeline-ui.test.mjs apps/studio/scripts/check.mjs
```

After adding the Conversation execution cards, the full Studio check and focused model/UI tests passed again. Focused Control Plane runs also passed:

```powershell
node --import tsx --test --test-force-exit test/agent-dag-controlled-loop.test.ts
node --import tsx --test --test-force-exit test/agent-dag-routing.test.ts
node --import tsx --test --test-force-exit test/agent-orchestration.test.ts
```

Focused tests also passed:

```powershell
node --test apps/studio/test/task-primary-path-simplification.test.mjs
node --test apps/studio/test/task-workspace-rail-ui.test.mjs
```

Real browser verification at 1280x720 confirmed:

- `Task activity 7/7` appears in the requested Conversation header location.
- Search, Session ID, and message count remain readable without overlap.
- Clicking the entry opens the `Task activity` drawer.
- The Workflow graph preserves the research -> backend/frontend parallel branch -> tester join -> approval -> reviewer -> end topology.
- Clicking an assigned node opens the Agent drawer with `Conversation` selected.

## Workspace Task Cleanup

The user explicitly requested permanent removal of every Task and Unassigned task.

Inventory before deletion:

- Total Sessions: 254
- Sessions with a Workspace project assignment: 38
- Unassigned Sessions: 216
- Hidden child/synthesis Sessions: 189 (subset of the total)
- Sessions with active Run IDs: 0

Cleanup procedure:

1. Listed all Sessions through `GET /api/sessions?visibility=all&projection=compact`.
2. Archived all 254 Sessions through `POST /api/sessions/bulk-archive` in batches of 100.
3. Permanently deleted all 254 through `DELETE /api/sessions/:sessionId`.
4. Observed zero archive failures and zero delete failures.
5. Verified active, all, archived, hidden, and Mission projections all returned zero while the API was online.

Read-only filesystem verification after the services stopped also showed zero JSON records in:

- `services/control-plane/data/sessions`
- `services/control-plane/data/session-messages`
- `services/control-plane/data/session-attachments`
- `services/control-plane/data/session-interventions`

Deletion semantics:

- Session, message, attachment, and intervention records were permanently removed.
- Workspace projects and project files were not removed.
- Workflows, Agents, provider connections, and settings were not removed.
- Run history, evidence, and audit records are intentionally retained by `deleteSession`.

Do not attempt to recover or reuse `sess_20260807T215124306Z_000_mocfrs`; it and every other Session were permanently deleted. Old Studio URLs may still display stale browser memory until refreshed but have no backing Session.

## Current Service State

At 2026-08-08 13:32 Asia/Shanghai:

- Studio: `http://127.0.0.1:5174` (listening, PID 9304)
- Additional Studio: `http://127.0.0.1:5175` (listening, PID 34544)
- Control Plane `6372`: not listening
- API Gateway `6373`: not listening
- Desktop Studio host `6374`: not listening

Port 5175 was previously proxying API traffic to 6373, so it cannot load live task data until the backend services restart.

The last successful online API verification immediately after deletion returned:

```text
active_tasks   = 0
all_tasks      = 0
archived_tasks = 0
hidden_tasks   = 0
missions       = 0
```

## Files in Scope

Main files changed for this UX:

- `apps/studio/src/app.js`
- `apps/studio/src/styles.css`
- `apps/studio/src/task-workspace-model.js`
- `apps/studio/src/conversation-timeline-model.js`
- `apps/studio/test/task-primary-path-simplification.test.mjs`
- `apps/studio/test/task-workspace-rail-ui.test.mjs`
- `apps/studio/test/task-workspace-model.test.mjs`
- `apps/studio/test/conversation-timeline-model.test.mjs`
- `apps/studio/test/conversation-timeline-ui.test.mjs`
- `apps/studio/scripts/check.mjs`

## Worktree Safety

The repository is heavily dirty with pre-existing user changes and generated evidence.

Do not:

- run `git reset --hard`, `git clean`, or broad checkout/revert commands;
- revert unrelated edits in `apps/studio/src/app.js` or `apps/studio/src/styles.css`;
- delete or rewrite `services/control-plane/data/**` directly;
- create new DAG/provider test Sessions merely to verify the empty inventory unless the user explicitly authorizes it;
- assume untracked Studio models/tests are disposable. Several are required by `apps/studio/scripts/check.mjs`.

## Known Residuals

- Before cleanup, one historical R30 Task projected `Completed` in the topbar while the result trigger projected `Blocked 7/7`. This is a lifecycle/result-projection inconsistency, not part of the Task activity entry implementation.
- A 390x844 responsive inspection found no horizontal document overflow, but the existing one-column task shell can place the Workspace below the sidebar and constrain the activity drawer vertically. Mobile shell behavior was not changed in this work.
- The current browser tab can contain stale pre-deletion task content. Refreshing it while the API is offline will show a connectivity/loading state, not live task data.

## Recommended Next Session Actions

1. Read this document and inspect the listed files before editing.
2. Restart the normal Desktop/service stack without triggering any E2E or provider task.
3. Verify `GET /api/sessions?visibility=all&projection=task_tree` returns zero.
4. Open Studio Tasks and verify no Workspace or Unassigned task rows remain.
5. Continue only with the user's next explicit request. Do not repopulate the task list for visual testing without permission.
