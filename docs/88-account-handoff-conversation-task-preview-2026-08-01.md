# Account Handoff: Conversation-First Task Workspace And Preview Closure

Date: 2026-08-01
Repository: `C:\project\my-mate`
Branch: `codex/data-03-registry-governance`
Base HEAD: `822df47b2e9784cd32e58b35c35640ac1608bf82`
Status: implementation and primary acceptance complete; independent Luna lane pending

## Purpose

This document is the single entry point for another account continuing the
current uncommitted batch. It records what changed, what was exercised in the
real Electron application, what is still open, and which worktree state must be
preserved.

The detailed product specification is
`docs/86-conversation-first-task-workspace-browser-preview.md`. The delivered
interaction and security contract is in
`docs/87-conversation-first-task-workspace-delivery-handoff.md`.

## Critical Worktree Rules

1. The worktree is intentionally dirty. Do not run `git reset --hard`, restore
   files, clean untracked files, or switch branches until the batch has been
   reviewed and deliberately committed.
2. Existing changes include earlier Provider resilience and long-task work in
   addition to the Task Workspace and Preview batch. Do not reduce the diff to
   only the most recent frontend changes.
3. `services/control-plane/data/browser-previews/` contains runtime state. Treat
   it as generated local data and review it separately before staging.
4. Provider keys and Desktop bridge tokens must not be written into source,
   evidence, documentation, screenshots, or commit messages.
5. The current verification report records a dirty baseline by design. Do not
   rewrite it to claim a clean commit until the implementation is actually
   committed and verification is rerun on that commit.

## Delivered Product Behavior

### Conversation-first Task Workspace

- Conversation is the primary center surface while a task is clarified,
  planned, ready, or running.
- Delegated Agent work is inserted once after the originating Main Agent
  message. Agent Summary, Conversation, Activity, and Outputs remain available
  through drilldown without exposing protocol JSON by default.
- The right rail is reduced to task context: `Guide`, `Outputs`, and `Preview`.
- Guide rows are projected from real AgentDag and delegation state rather than
  an invented generic lifecycle.
- Final deliverables lead Outputs; supporting evidence is collapsed and
  duplicate files/artifacts are removed.
- Completed tasks with unchecked quality show `Results ready`; quality review
  remains optional instead of masquerading as a completion blocker.

### Task-local Change Set Review

- Workspace changes are reviewed from inside the owning Task.
- The Desktop performs one native confirmation before apply. Cancellation keeps
  the Change Set pending and is not presented as an error.
- Apply feedback is scoped to the Change Set's Task and cannot leak into the
  currently selected unrelated Task.
- Successful apply upgrades or repairs the Workspace binding idempotently,
  settles stale `waiting_human` checkpoints, refreshes Outputs, and leaves the
  result available for Preview.
- Task switching clears transient notices so a previous Task's success or
  Preview message does not appear in the next Task.

### Embedded Electron Preview

- A task-owned `WebContentsView` displays an applied `.html` or `.htm` output,
  including non-`index.html` entry files.
- Rail and expanded modes reuse the same native page session.
- Back, forward, reload, desktop/mobile viewport, Console, expand/collapse,
  DevTools, external open, and close are available with responsive toolbar
  behavior.
- Reload keeps the native surface mounted while its state is `loading`, fixing
  the prior blank-surface race.
- Modals, command palettes, Agent drawers, and task switches unmount the native
  surface so it cannot cover Renderer UI.
- Desktop restart projects the prior Preview as stale/disconnected and requires
  explicit reopen from Outputs. It never claims the orphaned page is live.
- Console, failed requests, screenshots, origins, bounds, permissions,
  navigation, heartbeat, crash handling, fencing, and cleanup are owned by the
  main process. The Renderer receives only the typed Preview bridge.
- Public Browser Capability SSRF restrictions were not relaxed. Registered
  local Preview access remains task, Workspace capability, entry path, and
  exact-origin scoped.

## Main Implementation Areas

| Area | Important files | Responsibility |
| --- | --- | --- |
| Desktop host | `apps/desktop/src/preview-surface-host.cjs`, `apps/desktop/electron/main.cjs`, `apps/desktop/electron/preload.cjs` | Native Preview ownership, typed IPC, bounds, lifecycle, diagnostics, security, and cleanup. |
| Workspace Preview | `apps/desktop/src/workspace-preview.cjs`, `apps/desktop/src/browser-capability.cjs` | Capability-scoped local serving, arbitrary safe HTML entry support, and shared visible-page browser tools. |
| Studio projection | `apps/studio/src/task-workspace-model.js`, `apps/studio/src/app.js`, `apps/studio/src/styles.css` | Center/rail modes, Agent grouping, Guide, Outputs, Preview mount rules, task-local review, and responsive interaction. |
| Studio feedback | `apps/studio/src/feedback-center-model.js`, `apps/studio/src/task-guidance-model.js`, `apps/studio/src/workspace-change-diff-model.js` | Task-scoped notices, completion guidance, and Change Set selection/refresh behavior. |
| Control Plane | `services/control-plane/src/browser-preview-store.ts`, `services/control-plane/src/preview-owner.ts`, `services/control-plane/src/task-workspace-projection.ts`, `services/control-plane/src/app.ts` | Durable Preview records, ownership, bounded public projection, endpoints, and authoritative task state. |
| Workspace apply | `services/control-plane/src/conversation-coding-workspace.ts`, `services/control-plane/src/runtime/workspace-change-set.ts`, `services/control-plane/src/workspace-binding-store.ts`, `services/control-plane/src/task-checkpoint-store.ts` | Apply completion, binding repair, checkpoint settlement, final file projection, and idempotency. |
| Provider/long task | `services/control-plane/src/provider-fetch.ts`, `services/control-plane/src/conversation-provider.ts`, `services/control-plane/src/conversation-websocket.ts`, `services/control-plane/src/live-endurance-evidence.ts` | Retry classification, continuation behavior, live endurance evidence, and resilience work that predates the Preview closure but is part of this dirty batch. |

New and focused tests mirror these areas under `apps/desktop/test`,
`apps/studio/test`, and `services/control-plane/test`.

## Real Electron E2E Acceptance

E2E Workspace: `C:\project\studio-e2e-million-game`

Task: `sess_20260801T101510972Z_000_hsud4t`

Applied outputs:

- `dist/preview-e2e.html`
- `dist/PREVIEW-E2E.md`

The real Desktop interaction verified:

1. A non-index HTML output opens inside the embedded Preview.
2. Clicking `+1` changes the page counter from `0` to `1`.
3. Reload resets the counter to `0` and the page remains visible.
4. Console reports zero errors and zero failed requests.
5. Mobile mode and expanded mode work.
6. The expanded toolbar exposes all secondary controls.
7. A modal or command palette hides the native Preview.
8. Switching Tasks unmounts the previous Preview.
9. Restart marks the old Preview disconnected and offers reopen from Outputs.
10. Completed unchecked work displays `Results ready`.
11. Switching Tasks does not leak the prior Preview notice.

Evidence: `output/tw01-tw04-electron-e2e-2026-08-01`

The evidence set is indexed as
`conversation-first-preview-closure-2026-08-01` in
`docs/verification-evidence-index.json`. The index currently includes 14
allowed artifacts. The historical `01-before-fix-active-transaction.jpg` is
not included because the index allowlist accepts `.png` but not `.jpg`.

## Verification Baseline

Full verification was generated at `2026-08-01T11:22:08.444Z`:

- Node: `v22.12.0`
- Test files: `170`
- Test cases: `1,032`
- `npm run check`: passed
- `npm test`: passed
- Production AgentDag Desktop E2E: passed
- Conversation disconnect/refresh/restart/concurrent-Continue E2E: passed

Report: `output/verification/verification-report.md`

Evidence index scenario: `verification-baseline-tw04-2026-08-01`

Final post-documentation checks also passed:

```powershell
npm --prefix apps/studio run check
npm --prefix apps/desktop run check
npm --prefix services/control-plane run check
git diff --check
```

Desktop reported `55/55` tests. `git diff --check` emits only the existing
line-ending warning for `services/control-plane/src/app.ts`.

## Design And Agent Ownership

- Sol design review was completed before implementation closure.
- Terra implementation and targeted regression were completed.
- Luna is not available in the current model pool. Independent Luna regression
  is pending and must not be reported as passed by another model.

## Explicitly Open Work

### Independent Luna Acceptance

When Luna becomes available, rerun the agreed independent suites and the real
Electron smoke. Record exact pass, fail, or blocked evidence. Do not silently
substitute another model and retain the Luna label.

### TW-05 Supervised Development-server Preview

`TW-05` has not started. Its design is already recorded in
`docs/87-conversation-first-task-workspace-delivery-handoff.md` and includes:

- allowlisted manifest and package-manager adapters;
- trusted Desktop command resolution rather than model-provided shell;
- task-owned loopback port and process group;
- bounded readiness, logs, restart, timeout, and process-tree cleanup;
- exact-origin registration only after readiness;
- explicit `Start preview`, `Restart`, and `Stop` controls;
- restart-safe stale state and orphan cleanup;
- security tests for injection, path escape, port adoption, cross-task access,
  origin escape, secret redaction, and process cleanup.

Do not begin TW-05 until the receiving account has reviewed the current static
Preview acceptance and preserved this batch.

### Commit Baseline

No commit was created for this batch. The receiving account should first review
the complete diff and classify runtime/generated files. After a deliberate
commit, rerun full verification so the new report points to a clean immutable
commit rather than `822df47` plus a dirty worktree.

## Recommended Receiving-account Sequence

1. Read this document and `docs/87-conversation-first-task-workspace-delivery-handoff.md`.
2. Run `git status --short` and confirm the dirty worktree is still present.
3. Inspect the diff without reverting it: `git diff --stat` and `git diff`.
4. Keep `services/control-plane/data/browser-previews/` out of source staging
   unless a deliberate fixture is extracted and sanitized.
5. Rerun the three lightweight checks and `git diff --check`.
6. Perform Luna acceptance when the model is available.
7. Review and commit the current closure as one deliberate baseline, or split
   Provider endurance and Task Workspace/Preview into reviewable commits without
   changing behavior.
8. Only then begin TW-05.

## Related Status Documents

- `docs/08-current-status-and-next-steps.md`
- `docs/19-progress-tracking-checklist.md`
- `docs/77-p0-p5-p6-baseline.md`
- `docs/85-kimi-provider-resilience-and-soak.md`
- `docs/86-conversation-first-task-workspace-browser-preview.md`
- `docs/87-conversation-first-task-workspace-delivery-handoff.md`
- `docs/verification-evidence-index.json`
