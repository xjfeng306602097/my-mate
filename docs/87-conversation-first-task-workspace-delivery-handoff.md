# Conversation-First Task Workspace Delivery Handoff

Status: implementation and acceptance handoff
Date: 2026-08-01
Source specification: `docs/86-conversation-first-task-workspace-browser-preview.md`

## Delivery Decision

The Task workspace is now organized around one primary Conversation instead of
showing Conversation, progress, Agent activity, results, and technical runtime
facts as peer panels.

The product hierarchy is:

1. The center is the current Conversation, Decision, or explicitly expanded
   Preview.
2. The right rail is the compact task context: `Guide`, `Outputs`, and
   `Preview`.
3. Delegated Agent work appears once, immediately after the originating Main
   Agent message, and opens into Agent-specific detail only on demand.
4. Technical activity remains available through progressive disclosure and is
   not repeated in the primary Conversation.
5. A registered local Preview is a task-owned browser session shared by the
   visible Studio surface and Agent browser capabilities.

This preserves the operational and evidence model. It changes how canonical
task state is projected, grouped, and opened; it does not replace AgentDag,
child Sessions, Artifacts, Workspace Change Sets, or Conversation Actions.

## Reference Prototype Interpretation

The supplied Codex and Kimi references establish three useful patterns:

- A short task guide stays visible and updates in place while the detailed
  reasoning remains in the Conversation.
- Context and outputs are compact inventories, not additional activity feeds.
- Parallel Agents appear as concise working rows in the parent Conversation;
  selecting a row opens that Agent's own summary and Conversation.

My Mate adopts those information patterns without copying their visual chrome.
The Studio remains a dense operational workspace and retains explicit Result,
evidence, approval, and Workspace boundaries.

## Frontend Delivery

| Surface | Delivered behavior | Canonical source |
| --- | --- | --- |
| Center | Conversation is primary during clarify, plan, ready, and running states. Decisions and an explicitly expanded Preview may temporarily become primary. | Mission Workspace plus local UI selection |
| Agent group | One inline delegation group follows the originating message and updates in place. Duplicate `agent_activity` messages are suppressed when the group exists. | AgentDag plus delegation projection |
| Agent drawer | `Summary`, `Conversation`, `Activity`, and `Outputs`; Summary opens first. | Child Session and Agent delegation |
| Guide rail | Real DAG/delegation steps with queued, working, waiting, completed, failed, and skipped states. | `task_guide` projection |
| Outputs rail | Final deliverables lead; supporting Agent summaries and artifacts stay collapsed and are deduplicated from final Results. | Artifacts, Workspace changes, and Agent outputs |
| Preview rail | Task-owned page with back, forward, reload, desktop/mobile viewport, Console, expand, DevTools, external open, and close. | `browser_sessions` and Desktop Preview state |
| Responsive layout | Desktop uses a center plus bounded right rail. Narrow widths stack the primary surface before rail tabs without page-level horizontal overflow. | Studio layout rules |

## Interaction Contract

### Conversation And Agents

- Starting or opening an active task lands in Conversation.
- Agent rows display role, current state, latest summary, and output count only.
- Selecting an Agent opens Summary without navigating away from the parent
  task. Conversation and technical Activity are explicit secondary tabs.
- Main Agent synthesis remains a normal parent Conversation message after
  delegated work completes.
- Repeated tool events and progress messages do not create a second parent
  activity feed.

### Guide And Outputs

- Guide status is derived from canonical DAG/delegation state; the Renderer
  does not invent a generic lifecycle checklist.
- A Guide row opens Agent detail only when it owns a child Session.
- A failed or waiting step raises one `Needs attention` signal and its bounded
  blocker summary.
- Outputs use stable artifact, URI, or relative-path identity before falling
  back to a name/type identity.
- The same deliverable cannot appear as both a final Result and a supporting
  Agent artifact.

### Preview

- A user action opens Preview immediately for the focused task.
- An Agent-triggered Preview event may update the focused task only. Background
  tasks can report availability but cannot steal focus or replace the center.
- Rail and expanded modes mount the same native browser surface; switching mode
  changes bounds rather than creating a second page session.
- Opening a modal, Agent drawer, command palette, or other blocking overlay
  unmounts the native surface so it cannot cover Renderer UI.
- Switching tasks unmounts the prior task before mounting the next task.
- Close destroys the task Preview. Collapse or overlay visibility only
  unmounts it and preserves page state.
- Console and failed-request lists are bounded and redacted. Screenshots are
  stored as bounded evidence files rather than inserted into messages as
  unbounded base64.

## Backend Delivery

| Layer | Change | Boundary |
| --- | --- | --- |
| Desktop host | `PreviewSurfaceHost` owns `WebContentsView`, partitions, exact-origin policy, permissions, downloads, popups, bounds, diagnostics, screenshots, crashes, and cleanup. | Renderer receives no raw `webContents` or CDP handle. |
| Preload | A narrow `desktopHost.preview.*` bridge exposes only typed Preview operations. | Sender, task, session, Workspace capability, and bounds are validated in main. |
| Browser capability | Added reload, screenshot, console, failed-request, and viewport tools. Registered local Preview tools reuse the visible page. | Public browser localhost/private-address policy is unchanged. |
| Control Plane | Persists task-owned Preview sessions, projects browser state and a bounded debug summary, and injects the opaque session ID into authoritative world state. | Only the SHA-256 digest of the Workspace capability is persisted. |
| Task projection | Projects `task_guide`, `browser_sessions`, and `browser_debug_summary` from canonical records. | Public responses omit source roots, capability values, and CDP details. |
| Studio model | Derives center mode, rail tabs, Guide steps, output groups, delegation insertion, and Preview mount eligibility. | Renderer state cannot grant browser ownership. |

The ownership chain is:

```text
Workspace capability -> Task -> Preview session -> Native WebContents
                                      |-> Studio mount/bounds
                                      |-> typed Agent browser tools
                                      |-> bounded evidence/debug projection
```

## Hermes Agent Source Review

Hermes Agent commit `fa9e967a2dc9245f4ba2509ce149e1ae7bb869ec` was
reviewed as a direct implementation reference.

Hermes provides two relevant but separate paths:

- Its Desktop Preview pane creates an Electron `<webview>` with a persistent
  `persist:hermes-preview` partition and implements reload, Console, DevTools,
  load errors, file watching, and focused-session Preview routing.
- Its Agent browser tools use `agent-browser`, local Chromium, cloud providers,
  or a CDP endpoint. Sessions are isolated by `task_id`, and a persistent CDP
  supervisor is also keyed by task.

That source confirms the product value of a right-side Preview, Console, local
development routing, task isolation, and user-observable headed browsing. It
does not make the Desktop Preview webview and the Agent's task browser the same
page session. My Mate deliberately closes that gap for registered local
Previews and uses a main-process `WebContentsView` plus opaque capabilities
instead of enabling a general Renderer webview surface.

## 2026-08-01 Completion Evidence

`TW-01` through `TW-04` are complete. A real Electron Desktop E2E completed
Task `sess_20260801T101510972Z_000_hsud4t`; screenshots and captures are in
`output/tw01-tw04-electron-e2e-2026-08-01`.

The acceptance evidence covers a non-index HTML Preview, page interaction,
reload, desktop/mobile viewport switching, expanded Preview, native-surface
unmounting for both modals and task switches, stale state after Desktop restart
followed by explicit reopen, completed `Results ready` guidance, and
Task-scoped notice isolation.

The current independent baseline is `npm run verification`: 170 test files and
1,032 cases. See `output/verification/verification-report.md`. The Luna model
is currently unavailable, so independent Luna regression is explicitly pending,
not passed.

## Current Batch Acceptance

This batch is complete only when all of the following are green:

- Studio focused model tests and the full Studio check.
- Desktop Preview host and Browser Capability tests and the full Desktop check.
- Control Plane Preview store, task projection, capability, web capability,
  and product-intelligence regressions.
- Root `npm run check`, root `npm test`, and `git diff --check`.
- Desktop smoke for center Conversation, inline Agent group, Agent drilldown,
  Preview mount/reload/mobile/Console/expand/close, task switching, background
  focus, and modal/native-surface ordering.
- Narrow Studio smoke at 390 x 844 and 360 x 800 with no incoherent overlap or
  horizontal page overflow.

The independent test report is the release decision. A test limitation is
recorded as a limitation, not converted into a pass.

## Next Stage: Supervised Development Preview

The next implementation stage is `TW-05`, a supervised development-server
Preview. It has not started. It should begin only after the current static
Preview and shared-session acceptance is green.

### TW-05A Declared Start Contract

- Detect supported project manifests and package managers.
- Offer only declared, allowlisted preview scripts and adapters.
- Resolve the command and working directory on the trusted Desktop side.
- Never accept an arbitrary shell command, arbitrary source root, or arbitrary
  existing localhost process from the model.

### TW-05B Process Ownership

- Allocate a task-owned loopback port and child process group/Windows Job.
- Bind the process to Task ID, Workspace capability, source root, adapter, and
  Preview session.
- Capture bounded stdout/stderr, readiness, exit, restart count, and last error.
- Stop descendants on Preview close, task close, Workspace removal, Desktop
  shutdown, timeout, or failed readiness.

### TW-05C Readiness And Origin Registration

- Wait for an adapter-specific health signal with a bounded timeout.
- Register the exact origin only after readiness succeeds.
- Reuse the existing Preview ownership and exact-origin navigation policy.
- Do not broaden the public Browser Capability SSRF policy.

### TW-05D User And Agent Controls

- Studio adds `Start preview`, `Restart`, `Stop`, and a compact server-log
  status in the existing Preview surface.
- The focused user sees progress without an automatic center takeover.
- Agent tools receive only the opaque Preview session after registration and
  continue to operate on the same visible page.
- Failed start/restart creates one actionable summary, not a stream of parent
  Conversation messages.

### TW-05E Persistence And Recovery

- Persist the declared adapter and lifecycle record, never the Workspace
  capability value or secrets.
- On Desktop restart, mark orphaned processes/sessions stale and require an
  explicit or policy-approved restart; do not claim the old page is live.
- Preserve bounded logs and evidence needed to explain the failure.

### TW-05F Verification

- Unit tests for manifest detection, command allowlisting, port allocation,
  readiness, ownership, restart, timeout, and process-tree cleanup.
- Integration tests proving the Agent and Studio operate on the same page.
- Security tests for command injection, path escape, port adoption, cross-task
  access, origin escape, secret redaction, and orphan cleanup.
- Desktop smoke with a supported Vite fixture, including edit/reload, Console,
  mobile viewport, restart, task switch, close, and app shutdown.
- Full repository check and regression suite.

### TW-05 Non-Goals

- General localhost browsing or adopting an already-running process.
- Attaching to the user's normal Chrome/Edge profile.
- Arbitrary JavaScript or raw CDP access for the model.
- Password, cookie, storage, unrestricted upload/download, or credential
  inspection.
- Another redesign of the Conversation hierarchy.

## Handoff Rule

Development and test ownership stay separate. The development Agent completes
the implementation and deterministic checks. A fresh test Agent then reruns
the agreed suites, performs the interactive smoke, and reports pass, fail, or
blocked with exact evidence. Failures return to development before the batch is
declared complete.
