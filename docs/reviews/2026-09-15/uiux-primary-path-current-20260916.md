# UI/UX Primary Task Path Review (2026-09-16)

Scope: current `apps/studio` source only. This is a bounded source review, not a claim of Electron or browser interaction acceptance. No product code was changed by this review.

## Verdict

The four-phase Task lifecycle exists in source but is not rendered in the primary active-Task center. The primary path instead renders a decision panel and the conversation. This leaves the intended product narrative absent at the place users spend most of their time.

There is also a semantic collision: every `decision` phase is visually shown as **Review plan**, including a runtime approval and a final generated-file review. A user reviewing an output is therefore placed back on the planning step even though planning is already complete.

The Workflow drawer has a scheduled focus operation that does not verify it is still the active modal. If an Agent overlay becomes active before that timer runs, the timer can focus the background Workflow drawer.

## Primary Task Path

The current active-Task call chain is:

```text
renderDesktopCenter (app.js:23120)
  -> renderOrchestratorWorkbench (app.js:21949)
    -> renderGeneratedDecisionQueue (app.js:22043)
    -> renderTaskConversationRail (app.js:22046)
```

`renderTaskGuidance` is defined at `app.js:20942` and appears only inside `renderGeneratedMissionWorkspace` at `app.js:21516` and `app.js:21546`. There is no call site for `renderGeneratedMissionWorkspace` in the current `app.js`. The lifecycle markup is therefore dormant for the active Task center.

The minimal correction is to make the active workbench render one canonical Task header/guidance component above the decision queue and conversation. It should render once for every loaded Task, rather than depend on an optional generated UI-plan block. The current `renderTaskGuidance` function can remain the renderer initially, but its lifecycle model should be split from the generated-workspace experiment so its ownership is explicit.

## Decision Semantics

`deriveTaskGuidanceBase` assigns all of the following to phase `decision`:

| User state | Current source | Current visual lifecycle | Expected lifecycle |
| --- | --- | --- | --- |
| Proposed execution needs confirmation | `task-guidance-model.js:236-250` | Review plan | Review plan |
| Generated artifact/Change Set needs review | `task-guidance-model.js:215-232` | Review plan | Deliver result / Review output |
| Runtime approval or input is pending | `task-guidance-model.js:253-266` | Review plan | Run task / Waiting for you |

The mapping in `renderTaskGuidance` at `app.js:20972-20980` sends `decision` to visual index 1, whose label is `Review plan` (`app.js:20963-20968`). It does not inspect `primaryAction`, approval category, or whether execution has already started.

The minimal correction is to introduce a user-facing decision subtype in the guidance model, for example `plan_confirmation`, `runtime_approval`, `input_required`, and `deliverable_review`. Keep the existing internal phase for backward compatibility if needed, but map those subtypes to different visible states:

- `plan_confirmation` -> Review plan
- `runtime_approval` and `input_required` -> Run task, with `Waiting for you`
- `deliverable_review` -> Deliver result, with `Review output`

The first primary action already differs by source (`review-task-plan`, `open-task-inbox`, and `review-task-workspace-change`), so this is a narrow projection change rather than a workflow-state redesign.

## Workflow Drawer Focus

Opening a workflow details drawer follows:

```text
click open-task-workflow-detail (app.js:24749-24753)
  -> taskActivityController.openWorkflowInspection (task-activity-controller.js:90-101)
    -> render()
    -> focusInspection()
      -> setTimeout(... drawer close button.focus(), 0) (app.js:10567-10569)
```

The full-render and partial Task-surface paths do correctly preserve existing Workflow-drawer focus only when it remains the top modal: `restoreTaskWorkflowInspectionFocus` checks `activeStudioModal() === drawer` at `app.js:14170-14178`. The current regression `apps/studio/test/task-workflow-focus.test.mjs:21-45` proves that particular restore path does not take focus from an Agent overlay.

The scheduled *initial* focus path has no equivalent guard. It directly selects `[data-task-workflow-inspection-drawer]` at `app.js:10567-10569`, while `activeStudioModal` recognizes an Agent drawer as a later overlay at `app.js:14141-14151`. If an Agent overlay is rendered before the pending timer executes, the close button in the background Workflow drawer receives focus.

The minimal correction is to replace the anonymous timer with a guarded focus function: after render, find the Workflow drawer, return unless `activeStudioModal() === drawer`, then focus its close button. Cancel or supersede the pending timer when an Agent inspection opens. Add a regression that invokes the queued focus callback after an Agent drawer becomes active; the active element must remain in the Agent drawer.

## Test Fidelity Gap

`app.js:12932-12945` keeps retired markup strings in adapter comments so legacy regex tests continue to find selectors and text while actual rendering is delegated to `task-composer-view.js`. For example, `task-primary-path-simplification.test.mjs:189-201` reads source and matches strings instead of rendering the Task surface.

These tests are useful migration tripwires but do not establish that the primary UI contains the asserted controls or that their interaction works. The Task path above shows the same issue more directly: source has four lifecycle labels, but the main active Task workbench does not invoke their renderer.

Future UX acceptance should render `renderOrchestratorWorkbench` with fixtures for plan confirmation, runtime approval, artifact review, running, and result states. Browser/Electron acceptance should assert visible lifecycle labels, its sole primary action, and focus ownership after opening nested Workflow and Agent drawers.

## Current Protocol Verification Evidence

The following commands were re-run on the current source snapshot. Their unaltered terminal output is stored beside this review:

```powershell
# C:\project\my-mate\services\control-plane
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/runtime-worker-conversation-turn.test.ts
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/agent-dag-supervisor.test.ts

# C:\project\my-mate\services\runtime-worker
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/provider-adapters.test.ts
```

| Evidence | Result | Raw log |
| --- | --- | --- |
| Worker conversation route profile, recovery, completion, bounded retry | 27/27 pass | `docs/evidence/2026-09-16/runtime-worker-conversation-turn-20260916.log` |
| Empty DAG terminal and supervisor behavior | 8/8 pass | `docs/evidence/2026-09-16/agent-dag-supervisor-20260916.log` |
| Provider terminal normalization and Kimi aliases | 13/13 pass | `docs/evidence/2026-09-16/provider-adapters-20260916.log` |

The tests were run outside the Windows filesystem sandbox because Node's test runner cannot spawn child processes there (`spawn EPERM`). That sandbox error is not present in the saved test logs; the files contain only the successful normal-permission test output.

Source SHA-256 at test time:

```text
5BC98302EAA087F2463DE36DAD6AD4CF10689E6F6CD4716C85A94F6A8CD7BD2C  services/control-plane/src/runtime-worker-conversation-turn.ts
FA9C24715AE1C8258A3A5CCB04F64FF336E63FBB6D41391CB5337FAA9EAD7C46  services/control-plane/test/runtime-worker-conversation-turn.test.ts
E807BAAF339113FC782D7E1FCFD3BC270DCC4FD306B4EB6E00F0CFA002C69206  services/control-plane/src/agent-dag-runner.ts
1D6E67950928D410B9A8A446762130C88B586B80873FEC0E238E6BDD152DAAC3  services/control-plane/test/agent-dag-supervisor.test.ts
F8F954FD32D5DFC4DD238CD8C5C1C0BA31C7A8D7E92C58795978AC5690C00E36  services/runtime-worker/src/provider-adapters/kimi.ts
C81E784922E453FE445A998AF963816B3C8823F4903E5DCE78B161848B43C51A  services/runtime-worker/test/provider-adapters.test.ts
```
