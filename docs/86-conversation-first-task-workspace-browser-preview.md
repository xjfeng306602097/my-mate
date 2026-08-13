# Conversation-First Task Workspace And Embedded Browser Preview

Status: implementation-ready specification
Stage: `TW-01 -> TW-06`
Date: 2026-08-01

## Objective

The next Studio stage makes the Conversation the primary work surface while a
task is being clarified or executed, shows delegated Agent work inline in that
Conversation, and provides a task-scoped embedded browser for observing and
debugging local web output. Completed work promotes the selected Result into
the primary surface without losing Conversation context.

This stage reorganizes existing truth. It does not replace AgentDag, child
Sessions, Conversation Actions, Workspace Change Sets, Artifact records, or the
Browser Capability Host.

## Product Principles

1. The center surface has one primary subject: Conversation, a Decision, or a
   selected Result/Preview.
2. Agent work is a Conversation event, not a competing operations dashboard.
3. Task Guide shows the real decomposition, not a generic product lifecycle.
4. Result means a user-facing deliverable, not merely a flat file row.
5. Summary precedes detail. Raw tools, protocol events, tokens, and runtime
   internals remain available through progressive disclosure.
6. Browser observation and Agent browser control share one task-owned browser
   session whenever the target is a registered local preview.
7. Never weaken the public Browser Capability SSRF boundary to enable local
   debugging.

## Reference Prototype

Desktop default while planning or running:

```text
+------------------+--------------------------------------+----------------------+
| Tasks            | Conversation                         | Guide | Preview      |
|                  |                                      |                      |
| Current task     | You                                  | Task progress 2/5    |
| Other tasks      | Build and verify the application.    | check Understand     |
|                  |                                      | dot Implement        |
|                  | My Mate                              | circle Test          |
|                  | I split the work across 3 Agents.    | circle Review        |
|                  |                                      |                      |
|                  |  dot Frontend      Working           | Outputs 2            |
|                  |      Updating the responsive shell   | app preview          |
|                  |  check Backend     Completed         | test report          |
|                  |      API contract and tests returned |                      |
|                  |  circle Reviewer  Waiting           |                      |
|                  |                                      |                      |
|                  | Message My Mate...                   |                      |
+------------------+--------------------------------------+----------------------+
```

When the Preview tab is selected, the right rail shows the live page beside the
Conversation. `Expand` promotes the Preview to the center and preserves the
Conversation scroll position. When a task enters result review, the most
relevant Result may become the center subject automatically, but the product
must not auto-open a browser for a background or unfocused task.

Narrow layout order:

```text
Task header
Current primary surface
Composer or Result actions
Guide / Outputs / Preview segmented tabs
```

No horizontal page overflow is allowed at 390 x 844 or 360 x 800.

## Information Architecture

### Left Task Inventory

- Retain the task list and current phase label.
- Keep task titles to two visual lines and do not expose raw Run or AgentDag
  identifiers.
- `New task` is secondary while a task is selected.

### Center Primary Surface

The center mode is derived from user intent and task phase:

| Phase | Default center mode |
| --- | --- |
| clarify, prepare, ready, running | Conversation |
| waiting for approval/input | Decision |
| review, result, completed | selected Result when previewable; otherwise Conversation with final synthesis |
| recovery | Conversation with one recovery action |

Users may explicitly switch between Conversation and an open Result/Preview.
The application preserves independent scroll positions.

### Right Rail

The rail has stable tabs rather than stacked competing panels:

- `Guide`: real task steps and current blocker.
- `Outputs`: final deliverables first; supporting Agent artifacts collapsed.
- `Preview`: appears only after a preview target exists.

The rail is resizable within bounded desktop dimensions. It must be collapsible
without losing state.

### Technical Details

Activity Timeline, full tool calls, provider/model routing, token accounting,
compaction, protocol messages, raw evidence, replay, and trace remain under
`Plan and technical details` or Advanced. They are not rendered in the normal
Conversation and Result hierarchy.

## Agent Work In Conversation

### Delegation Group

When the Main Agent starts an AgentDag, render one delegation group directly
after the originating Main Agent message. The group is keyed by `agent_dag_id`
and updates in place.

Each Agent row shows only:

- role or human-readable node name;
- `Queued`, `Working`, `Waiting for you`, `Completed`, or `Failed`;
- one bounded latest summary;
- elapsed time or output count when useful.

Do not append a new parent Conversation message for every progress event. Tool
starts, deltas, checkpoints, and protocol messages update the row or remain in
the drilldown.

### Agent Drilldown

Clicking an Agent opens the existing detail drawer. Change the tabs and default
order to:

1. `Summary` (default)
2. `Conversation`
3. `Activity`
4. `Outputs`

`Summary` contains the objective, current/final summary, blocker, result status,
and output links. `Open full task` remains the deepest navigation level.

### Main Agent Synthesis

After all required Agent work is terminal, one Main Agent synthesis follows the
delegation group. Raw child responses are not copied wholesale into the parent
Conversation.

## Task Guide Contract

The first implementation derives guide steps from the canonical AgentDag and
its Agent delegations. It must not introduce a second task-plan database.

Each projected step contains:

```json
{
  "step_id": "node id",
  "title": "human-readable objective",
  "status": "queued | working | waiting_human | completed | failed | skipped",
  "summary": "bounded current or final summary",
  "agent_name": "optional progressive detail",
  "output_count": 0,
  "child_session_id": "optional",
  "blocked_reason": "optional"
}
```

For direct, non-AgentDag tasks, project at most three meaningful steps from the
MissionSpec, task checkpoint, and latest Conversation action. Do not show the
generic `Understand / Plan / Confirm / Run / Review / Done` rail as the task
decomposition.

## Result And Preview Interaction

- Select a Result once to open its in-Studio detail or preview.
- HTML/site Results open in the Preview rail by default.
- `Expand` moves the Preview to the center.
- Code changes open the existing diff viewer.
- Image, PDF, document, spreadsheet, and generated artifact records continue to
  use their typed viewers.
- A second explicit action may open the target in an external browser or OS
  application.
- Group `Final outputs` separately from collapsed `Supporting outputs`.

## Embedded Browser Architecture

### Existing Foundations To Reuse

- `apps/desktop/src/browser-capability.cjs`: typed Agent browser sessions and
  public URL safety policy.
- `apps/desktop/src/workspace-preview.cjs`: nonce-scoped Workspace static
  preview hosting.
- Desktop capability IPC and durable Conversation Actions.
- Studio Result preview actions and Agent event streaming.

### Desktop Preview Surface

Implement the embedded page in the Electron main process with
`WebContentsView`, not a Renderer-created unrestricted iframe and not a global
`webviewTag` enablement.

The Desktop host owns:

- preview creation and destruction;
- task/workspace/session ownership;
- WebContents partition and navigation policy;
- bounds supplied by the trusted Studio preload bridge;
- reload, back, forward, viewport, focus, and user-only DevTools commands;
- console, load failure, renderer failure, and bounded network-failure events.

The Studio Renderer receives opaque IDs and sanitized state. It never receives
raw CDP endpoints or arbitrary WebContents access.

### Shared Agent/User Session

For a registered local preview, Agent tools and the visible Preview must operate
on the same task-owned WebContents. Refactor the isolated browser path as needed
so visibility is a mount/unmount concern, not a second navigation session.

External Chrome/Edge CDP sessions remain separate visible browser windows in
this stage. Studio may show their URL/status/action history, but does not need to
embed an external browser process.

### Registered Local Preview

Do not allow `browser_navigate` to arbitrary localhost URLs. Add a separate
registered-preview path:

1. Workspace Preview Host or a supervised dev-server flow creates a preview.
2. Desktop returns an opaque `preview_session_id` and exact allowed origin.
3. The session binds task ID, Workspace capability, source root, process/static
   host, nonce, and lifecycle.
4. Agent local navigation accepts the opaque preview session, not an arbitrary
   port.
5. Requests outside the registered origin are blocked unless they pass the
   existing public URL policy and an applicable user decision.
6. Internal Control Plane, Gateway, Studio, metadata, loopback, private, and
   reserved destinations remain blocked.

The first delivery must support the existing static Workspace Preview. A
supervised Vite/React dev-server adapter may be added only if it has explicit
process ownership, bounded command configuration, health readiness, cleanup,
and exact-origin registration.

### Browser Tools

Retain existing tools and add bounded tools needed for debugging:

- `browser_reload`
- `browser_screenshot`
- `browser_console`
- `browser_network_failures`
- `browser_set_viewport`

No arbitrary JavaScript, raw selector, raw CDP, cookie, storage, filesystem,
credential, or unrestricted localhost tool is introduced.

Console and network outputs are bounded, redact authorization/cookie values,
and are recorded as Evidence/Conversation Action results. Screenshots use
artifact storage or another bounded evidence reference rather than unbounded
base64 in Session messages.

## Studio Interaction Details

### Opening Behavior

- A user click on a Result or Browser action opens Preview immediately.
- An Agent-driven `preview.open` affects only the currently focused task.
- Background tasks add an unread Preview indicator but never steal focus.
- A `Follow Agent browser` task preference may reveal the current focused
  Agent browser automatically; default behavior remains user-controlled.

### Preview Toolbar

Use familiar icons with tooltips for:

- Back
- Forward
- Reload
- Desktop/mobile viewport segmented control
- Console toggle with error/warning count
- Expand/collapse
- User-only DevTools
- Open externally
- Close

The toolbar displays a compact, non-editable origin by default. Arbitrary URL
entry is not part of the registered local-preview flow.

### Conversation Projection

Browser activity appears as one in-place Conversation action group:

```text
Browser - inspecting http://127.0.0.1:<port>
2 console errors / 1 failed request / mobile viewport
[Open preview]
```

Do not emit one parent message per click, snapshot, or console line. The detail
drawer or Technical Details contains the full bounded action history.

## Backend And Contract Changes

### Desktop Main/Preload

- Add a `PreviewSurfaceHost` owning `WebContentsView` instances.
- Add narrow preload methods for create/mount/bounds/navigate/reload/history,
  viewport, console retrieval, DevTools, external open, and close.
- Validate sender, task ownership, Workspace capability, IDs, bounds, and
  requested operations in the main process.
- Destroy all preview WebContents and supervised hosts at app shutdown and task
  close.

### Control Plane

- Register the additional bounded browser capabilities.
- Persist Browser action/evidence results using the current Conversation Action
  pipeline.
- Project task-owned browser sessions and the latest bounded debug summary into
  Mission Workspace responses.
- Project guide steps from canonical AgentDag/delegation state.
- Preserve child Session and `agent_dag_id` linkage required to attach the
  delegation group to its originating Conversation turn.

### API Gateway And Shared Types

Update OpenAPI/generated types only if the Control Plane response contract
changes. Run generated drift checks. Desktop-only mount/bounds IPC is not a
public HTTP API.

### Studio

- Replace the fixed Conversation side rail with the phase-aware center and
  tabbed Guide/Outputs/Preview rail.
- Render Agent delegation groups inside the parent Conversation.
- Reuse the existing Agent drawer after adding Summary and changing the default
  tab.
- Collapse Activity Timeline into technical details.
- Add Preview toolbar, mount container, empty/loading/error/crashed states, and
  narrow fallback.

## Delivery Stages

### TW-01 Conversation hierarchy

- Conversation becomes the center surface for active work.
- Duplicate header/guidance/activity facts are removed.
- Agent delegation groups render inline and update in place.
- Agent drawer defaults to Summary.

### TW-02 Guide and Result rail

- Real AgentDag steps replace the generic lifecycle presentation.
- Final and supporting outputs are separated.
- Selecting a Result opens the correct viewer without losing task state.

### TW-03 Embedded static Preview

- Desktop `WebContentsView` host and secure IPC are implemented.
- Existing nonce-scoped static Workspace Preview renders inside Studio.
- Preview tabs, toolbar, resize, center expansion, and lifecycle cleanup work.

### TW-04 Shared Agent browser observation

- Registered local preview is controlled and observed through the same
  task-owned browser session.
- Browser actions update Conversation in place.
- Console, network failures, screenshots, reload, and viewport are available as
  bounded tools/evidence.

### TW-05 Supervised dev-server preview

- Add only after the static path is accepted.
- Start, health-check, restart, and stop a supported local development server.
- Never adopt an arbitrary existing loopback process.

### TW-06 Acceptance and hardening

- Security, ownership, cleanup, crash, restart, responsive, browser, smoke, and
  aggregate regression acceptance pass.

## Acceptance Criteria

1. An active task opens with Conversation in the center and no duplicated
   Activity copy above the fold.
2. A Main Agent delegation produces one inline group; Agent status updates do
   not append duplicate parent messages.
3. Clicking an Agent opens Summary, Conversation, Activity, and Outputs, with
   Summary selected initially.
4. Guide rows correspond to real canonical task steps and reflect running,
   waiting, completed, and failed states.
5. Selecting an HTML Result opens an embedded Preview for the same task and
   Workspace.
6. The user can observe the same local page state the Agent navigates and
   modifies.
7. Console errors and failed requests are visible, bounded, and available to
   the Agent through typed capabilities.
8. Mobile viewport switching changes the actual page viewport without resizing
   or overlapping Studio controls.
9. A background task cannot steal Preview focus.
10. Arbitrary localhost/private navigation remains blocked.
11. Task close, Preview close, Desktop shutdown, and renderer crash release
    browser and preview resources.
12. Studio has no console errors in normal use; 1440 x 900, 390 x 844, and
    360 x 800 visual checks show no incoherent overlap or page overflow.
13. Desktop browser security, Workspace preview, Agent orchestration,
    Conversation, Studio checks, generated contracts, and root regression tests
    remain green.

## Explicit Non-Goals For This Stage

- Attaching to the user's normal Chrome or Edge profile.
- Embedding an external Chrome/Edge process in Studio.
- Arbitrary CDP or JavaScript execution by the model.
- General access to localhost or private networks.
- Browser file upload, unrestricted download, password-store access, cookies,
  or local storage inspection.
- Replacing the existing typed Artifact viewers with a browser iframe.
- Rewriting AgentDag or child Session persistence.

## Required Verification

- Focused Studio model/component tests for guide projection, inline Agent
  groups, phase-aware center mode, Result routing, and Preview state.
- Desktop tests for PreviewSurfaceHost ownership, bounds, navigation, permission,
  popup/download, crash, and cleanup behavior.
- Browser Capability tests for new tools, redaction, evidence bounds, and
  registered-local-preview policy.
- Existing `apps/desktop` browser and Workspace preview smokes.
- Real local Studio/Desktop smoke showing Conversation, an inline Agent group,
  an embedded static page, viewport change, console capture, reload, and close.
- `npm run check`
- `npm test`
- `git diff --check`

## Reference Implementation Notes

Hermes Agent commit `f21332f07384cf1582be2b96e7e64dbc18fba0b8`
was inspected for its Desktop Preview rail, unified Preview target store,
focused-session routing, webview console integration, and Browser Provider
separation. My Mate adopts the product patterns but keeps its stricter typed
capability, task ownership, and localhost isolation boundaries.
