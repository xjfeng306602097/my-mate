# UI/UX implementation status — 2026-09-17

## Latest candidate status

**2026-09-17 production reliability follow-up:** Current Memory, completion-lineage, Worker receipt recovery, Reviewer coverage and DAG scheduler work is tracked in [production-closure-20260917.md](production-closure-20260917.md). That record also preserves the remaining historical acceptance, final native interaction and Docker gates; the earlier visual migration pass below does not close them.

**2026-09-17 prototype-style migration:** The approved `show-me-uiux-direction.html` style now drives the shared desktop shell, navigation, Task header/composer, inspection drawers and secondary page theme. Studio checks passed 470/470; the final real Electron renderer acceptance and separate native 157.744% zoom check passed after correcting composer clipping. The implementation, screenshots, source/runtime hashes and explicit release limits are recorded in [desktop-prototype-migration-20260917.md](desktop-prototype-migration-20260917.md). The chronological records below describe earlier candidates and backend acceptance; their counts and visual-status statements are not the latest migration result.

The next main-Task visual pass removes the duplicated header status and Guidance explanation, while preserving task identity and its status dot. Completed Guidance now has explicit `Show details` / `Hide details` text and a disclosure indicator. The full Studio suite passed **466/466** (`output/studio-tests-20260917-visual-polish.log`). The isolated package mapping is `task-visual-polish-fingerprints.json`. Native Windows input verified the updated completed conversation at measured **157.744% Electron zoom**, including expansion/collapse and wheel input over the message body reaching the full composer. Evidence under `tmp/desktop-resilience-20260917`: `native-layout-2026-09-17T06-13-21-172Z` (collapsed), `06-14-23-663Z` (expanded), `06-15-10-724Z` (composer visible), and `06-15-35-138Z` (100% restored). This is acceptance of the main-Task visual changes, not a full product redesign or release.

The original historical DAG reached five completed nodes after the End budget-boundary fix, without re-running completed workers or increasing its ten AgentRun budget uses. The missing terminal-event window is now fixed: relational primary finalization commits the DAG snapshot, root AgentRun, and terminal event in one fenced transaction; a lease-safe terminal repair helper also repairs an already terminal snapshot without dispatching nodes. Final-summary recovery repairs the terminal event before aggregation. Parent checkpoint reconciliation is guarded by DAG ownership, acceptance, and checkpoint identity, so a late old DAG cannot overwrite a newer failure. Source typecheck and targeted route/restart/aggregation regressions pass. The old native `Failed` beside `5 of 5 succeeded` capture remains preserved as historical failure evidence; a fresh native rerun after restarting the isolated Control Plane is still pending.

The resumed native recovery check found and fixed additional UI gaps. The compact Workflow-details gate now preserves its recovery category and offers only `Abandon previous attempt`. A current pending receipt decision takes priority over older checkpoint/sibling failures in Guidance, the selected task's sidebar label, the page header, the execution entry, and the Workflow rail; the failed sibling itself remains visibly failed. `Review recovery` now opens the current conversation's Workflow rail instead of navigating to the advanced Agents page. Native interaction verified these states and the in-session action; `native-layout-2026-09-17T05-25-35-621Z.json/.png` records the settled result.

One native click on `Abandon previous attempt` submitted the exact top-level `decision: abandon`; `native-abandon-result.json` preserves the response and ensuing retryable DAG failure. The subsequent UI run exposed a hidden retry action: an older failed checkpoint masked a valid backend retry plan. Guidance now exposes `Retry workflow` only when a current DAG has an explicitly retryable plan. The original timeout is preserved under `apps/studio/output/desktop-natural-language-dag-e2e/acceptance_plan_mu4g7fkt/resume-2026-09-17T05-27-29-971Z`. A later real renderer retry completed worker B, synthesis, and an accepted Reviewer, but End remained queued with DAG ready; backend closure is still under investigation and this is not a passing complete DAG E2E.

The preceding full Studio run passed **461/461** (`output/studio-tests-20260917-recovery-entry-final.log`). The subsequent retry-action adjustment passed the guidance suite **31/31**. These counts are source regressions, not all-page native acceptance. Candidate mappings are `recovery-ui-entry-final-fingerprints.json` and `recovery-ui-retry-fingerprints.json` under the isolated evidence directory.

UI/UX implementation is partly accepted, not fully released. The resumed r3 package was built successfully (`output/desktop-pack-20260917-resumed-r3-allowed-retry.log`) and opened with the existing isolated acceptance profile. Its snapshot is recorded by `tmp/desktop-resilience-20260917/resumed-r3-fingerprints.json`. A later one-line conversation scroll fix was staged into this package for native verification; its hashes and evidence are in `tmp/desktop-resilience-20260917/native-scroll-closure.json`. This isolated build has not replaced the user's normal installation/profile.

The preceding full Studio regression passed **455/455** (`output/studio-tests-20260917-receipt-closure.log`), including the initial explicit receipt-gate actions. An earlier full run was 448/448. Native Windows interaction verified draft typing, Ctrl+A, and replacement in an earlier candidate; details are in `tmp/desktop-resilience-20260917/native-ui-observations.md`. Test counts and earlier interaction evidence are not a claim that every path was rerun on the latest package.

Electron Chromium-input acceptance now has two reviewed passing records:

- `apps/studio/output/desktop-ui-acceptance-e2e/2026-09-16T18-18-48-174Z/evidence.json`: Setup focus/draft return, Inbox navigation to an actually loaded existing conversation, and Memory optional/core error presentation. Memory errors are renderer fetch fixtures. Narrow page-scale captures show the actual selected project/model; page scale is pinch emulation, **not Electron desktop zoom**.
- `apps/studio/output/desktop-conversation-resilience-e2e/2026-09-16T18-14-57-900Z/evidence.json`: network reconnect and renderer reload retain one Provider request; post-reload output advances from chunk 1 to 15. Managed Control Plane restart changes PID and automatically resumes with one replacement request. Competing Continue is rejected. Final checkpoint and visible task/sidebar status are Completed. Total Provider attempts are **2 (1 aborted, 1 completed)**, not exactly-once Provider execution across restart.

The initial resilience terminal screenshot captured `Loading models...` and an Unassigned task before inventory/registry settled. A supplemental navigation-only check at `apps/studio/output/desktop-conversation-resilience-e2e/2026-09-16T18-28-36-778Z/evidence.json` now verifies the selected task under project-a, loaded persisted model, completed header/sidebar and visible recovery result. The normal driver also requires this gate before its final capture. The earlier `18-14-21-090Z` UI record is retained but its Inbox screenshot captured a New Task/loading surface, so it is insufficient evidence for that scenario.

Native existing-folder selection passed after the Windows picker appeared and the user-facing Select folder action returned to the task. At this point in the chronology, new-folder creation had not yet been covered; the later native record below closes that gap. **Actual desktop zoom exposed a UI defect:** at approximately 158% the header/Guidance/composer squeezed the conversation body out of view. The implementation now collapses completed-task Guidance by default, gives the conversation explicit grid placement and minimum vertical space, and allows the center pane to scroll. The resumed native rerun verified readable content at 157.74% (DPR 2.366161 / baseline 1.5, visualViewport.scale 1), Guidance expansion/collapse, and return to 100% with a 446px message viewport.

That rerun also found a second real usability defect: the message pane's `overscroll-behavior: contain` trapped the mouse wheel even when the pane itself had no scroll range. Removing that inner containment preserves the outer center's containment and lets wheel input reach the rest of the conversation. Native input over the message body now reaches the fully visible composer and returns to the top. Read-only geometry and matching PNG records: `native-layout-2026-09-17T04-10-51-357Z` (bottom), `04-11-26-152Z` (top), and `04-12-44-288Z` (100% restored), all under `tmp/desktop-resilience-20260917`. The focused existing rail suite passed 22/22 after this CSS change. This closes the tested completed-conversation high-zoom case, not every page or execution phase.

The navigation-only settled-session check also passed on the latest package (`apps/studio/output/desktop-conversation-resilience-e2e/2026-09-16T19-06-16-603Z/evidence.json`). It does not repeat the earlier disconnect/restart exercise.

On resumption the earlier package's `My Mate.exe` was absent; the cause is unknown. The initial r3 rebuild attempts encountered approval-review timeouts and sandbox `EPERM`; those logs remain preserved. A later normal-permission build succeeded, and r3's actual Studio UI was tested. The settled-session navigation check also passed on r3 (`apps/studio/output/desktop-conversation-resilience-e2e/2026-09-17T03-54-34-570Z/evidence.json`); this was not a repeat of the full disconnect/restart exercise.

Native **new-folder creation and task ownership** subsequently passed on r3. The user path was Add Workspace → type `project-native-created-0917` → Create Workspace → choose the isolated parent in the Windows directory picker → New task → type → Send. Session `sess_20260917T043224034Z_000_y2yl3p` completed under the new Workspace using the local deterministic Provider; it did not move into Unassigned. `native-new-workspace-evidence.json` and `native-layout-2026-09-17T04-33-21-470Z.json/.png`, under `tmp/desktop-resilience-20260917`, record the matching registered Project, session binding, Provider and visible completed state. This closes the earlier new-folder coverage gap.

The receipt-recovery UI also had a confirmed action mismatch: the task drawer sent `continue`/`stop` or nested typed JSON, but recovery consumes a top-level `decision: abandon`. Task inspection and the full DAG page now expose the explicit abandon action and send that exact payload. Generic automatic gate approval excludes these gates. Model, rendered controls and both actual JavaScript handlers have behavioral regression coverage; the original historical task is still awaiting application-level recovery verification.

Still open: full application acceptance after remaining backend recovery changes, natural-language DAG recovery through the application, and real container execution. All earlier failed attempts remain preserved. The implemented work improves interaction, information hierarchy, and layout; a complete visual redesign and full UI/UX acceptance have not been established. The main-Task header repetition and Guidance disclosure gaps are addressed by the latest native-verified pass above. Dense advanced DAG information is receiving a separate visual pass; consistent spacing, typography, icons, and localized wording across the whole application remain broader work.

This update records the remaining UI/UX fixes completed after the 2026-09-16 review.

## Completed

- Task detail snapshots now update the task inventory with the canonical terminal session status, so the header and sidebar do not remain on different states after a local refresh.
- Conversation deduplication normalizes provenance from both nested and flattened Gateway records. A later narrative projection cannot replace a Provider sourced reply with an unknown or local label.
- Setup clears the displayed verification state as soon as its draft is edited. `Finish setup` therefore cannot reuse a previous connection's verification after changing its model, endpoint, or credential.
- Setup remembers the invoking control, focuses the first dialog control on open, and restores the invoking control after close or Escape.
- Inbox approval and human input cards can open a task directly from `session_id`, even when the run-to-task inventory projection is unavailable.
- Memory Center uses `Promise.allSettled` for its independent panels. A failed diagnostics panel leaves canonical records visible and shows a partial refresh notice.
- Advanced navigation keeps legacy record links collapsed until requested.
- Legacy Workspace records are backfilled into relational storage when required. Separately, managed Provider creation now saves the connection and encrypted credential in one transaction; the observed FK failure was caused by writing the credential before its referenced connection, not by a missing default Workspace.

## Historical Source Verification

- `task-workspace-model.test.mjs`: 47/47
- `task-workspace-rail-ui.test.mjs`: 21/21
- `task-inventory-status-ui.test.mjs`: 5/5
- `setup-connection-model.test.mjs`: 11/11
- `memory-load-resilience.test.mjs`: 2/2
- `desktop-conversation-resilience-driver.test.mjs`: 3/3
- JavaScript syntax checks and `git diff --check`: passed

This was source and local Node-test evidence only. It did not establish native Electron acceptance.

## Historical Acceptance Boundary

- The 2026-09-17 targeted source suite passed 133/133. It includes a renderer-level Inbox regression: Approval and human-input cards now use their own `session_id` to render `Open task` even when the current task inventory has no matching mission projection.
- The active Task workbench now renders the four-phase Guidance panel (Understand request, Review plan, Run task, Deliver result). Guidance owns the page-level next action while the decision summary remains supplementary, so the same action is not rendered twice.
- This verifies rendered HTML for the listed state fixtures and the deterministic desktop-driver contract; it is not a native Electron interaction result.

## Earlier Packaged Attempts (superseded by the records above)

- A current isolated Electron package was launched on 2026-09-17 with Control Plane, Gateway, Studio, and CDP healthy on ports 19462 through 19465.
- Two resilience attempts stopped before Session creation. The temporary managed Provider write returned `FOREIGN KEY constraint failed`; both evidence files record zero Provider requests and no Control Plane restart. The product-level managed-credential write order is under repair, so this is not a recovery-pass result.
- The first read-only UI driver run reached the real Setup modal but exposed an assertion that combined the Settings focus state with the hidden Task composer. That driver assertion is corrected. A follow-up run could not deliver CDP focus to the visible enabled textarea, so it has no pass evidence yet.
- The current source removes the duplicate fresh-profile `Set up model` entry, normalizes Settings with the navigation tabs, and replaces the sidebar `Cmd` and `Ref` labels with accessible symbols. Those visual changes require a rebuilt package and a completed renderer run before they can be accepted.
