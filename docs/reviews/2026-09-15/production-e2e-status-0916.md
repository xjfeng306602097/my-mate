# Production E2E Status - 2026-09-16

## Latest update: v8 upgrade and actual native task creation

**Full production acceptance remains incomplete.** v8 successfully upgraded the existing isolated v6 profile without reseeding. It added `conversation:0023` before the compatibility gate. Both synthetic Provider rows retain their full-row SHA-256 (`c57978f83983ab27b1f3dd7236e021a30c0d178e1f2fe81a8d0c35ebed618cab`), and all five primary cutover phases/watermarks are unchanged. There were zero tasks before this upgrade; actual-profile historical task preservation is therefore not demonstrated by this run.

- Executable: `tmp/desktop-harness-acceptance/packaged-v8-upgrade/win-unpacked/My Mate.exe`; main PID at launch: 41204.
- Existing profile/data: `tmp/desktop-harness-acceptance/profile-final-0916-v6` / `runtime`.
- Ports: Control Plane 26472, Gateway 26473, Studio 26474, fixture Provider 26475, CDP 26476.
- v8 packaged and source app.js at packaging: `9402F5974F7C0AC40DA15DE1C79807E01DC0483517D447F28EFED9E8B6C1789E`.
- Runtime manifest: `BC9C06C8E467AA2DBCC5E00F03885ED92A6020C377361420445D4B70E5D59946`. The EXE hash alone is insufficient because the separate runtime changes without changing the Electron EXE.
- Evidence: `tmp/desktop-harness-acceptance/final-0916/launch-v8-upgrade.json`, `pre-upgrade-data.json`, `post-upgrade-data.json`. Startup reached services-ready/studio-loaded; Studio returned HTTP 200.

**Actual native send verified:** entered `ACCEPTANCE_PLAN_MANUAL0916` and a request for two independent research branches, synthesis, and a reviewable proposal awaiting confirmation, then clicked Send. Without resending, subsequent native observation and read-only Studio-proxied GET confirmed session `sess_20260916T050052017Z_000_vss1yh`, correctly bound to project-a. The session returned a generic deterministic fixture response and completed; no Proposal/DAG was created. This is evidence for one native task creation and workspace binding, not successful natural-language DAG acceptance.

**New defects:** the same window displayed Completed in its header and Clarifying in its sidebar. Astra traced terminal handling to partial workspace rendering that updates the header but leaves the sidebar status DOM unchanged. The reply displayed Local response although its persisted text record is Provider-sourced; transcript deduplication retained a later narrative message without provenance, then assumed local. The DAG intent diagnosis found `mode=direct`, `requires_dag=false` and no `dag_propose` in projected Provider tools. The fixture marker was valid; the failure preceded fixture tool generation. These are open product findings, not driver input failures.

Evidence: `tmp/desktop-harness-acceptance/final-0916/native-manual-send-observation.json` and the UI/UX review. GET assertions must use the existing Studio `/api` proxy; direct CP requests correctly return 401. No auth boundary was disabled or credential exposed.

Skills UI source changes after packaging are outside the v8 evidence. Complete A/B concurrency, queue/reload/restart, natural-language DAG, and container Skill/Worker acceptance remain open. The user instance and its Provider configuration are unchanged.

## Earlier isolated v6 pre-final baseline

The earlier v5 launch failure below is historical. A new isolated **v6-pre-final** Electron build now starts successfully with its own supervised services and relational-primary fixture data. This is still **not full production acceptance**: the package predates the final queue/receipt fixes, and final business-flow E2E has not passed.

Verified runtime identity:

- Executable: `tmp/desktop-harness-acceptance/packaged-v6-pre-final/win-unpacked/My Mate.exe`, SHA-256 `EAE4416CB99E5E05DF876065C0A4F74E8D37C6F0236C226F16C1978E23A4D5E9`.
- Electron profile: `tmp/desktop-harness-acceptance/profile-final-0916-v6`; Control Plane data: its `runtime` directory.
- Main PID 34828; supervised CP 17984 / Gateway 46812 / Studio 8392 at 26472 / 26473 / 26474 when verified. CDP 26476; synthetic loopback Provider 26475.
- The five fixture domains are relational primary. Evidence: `tmp/desktop-harness-acceptance/final-0916/provider-health.json` and `launch-v6-pre-final.json`.
- Startup log records `services-ready` and `studio-loaded`. The unpacked build logs a missing `app-update.yml`; startup still succeeds. Installer update behavior is not assessed here.

**Actual native UI completed:** clicked Add Workspace → Add existing folder; used the Windows folder dialog to select `tmp/desktop-harness-acceptance/final-0916/project-a`; confirmed the chooser; observed the app modal close, project-a appear in the sidebar, and the new-task Workspace summary show project-a. The profile's `workspace-projects.json` records active project `39946d60-8dba-47f4-ba79-20d9098fd29d`, registered project `project_613d809e-ac20-436c-958d-5a27c8c742e9`, and the correct root path. No API preseed substituted for this selection.

**Additional UI review:** navigated Advanced → Settings → Manage model, inspected the setup dialog, and closed it with Escape. No connection changes were submitted. This confirms discoverability/layout observations, not Provider verification or focus restoration acceptance.

The user's existing v5 instance (PID 38172, regular roaming profile, services at 6372–6374) was preserved. No user Provider settings were overwritten. Tests use only synthetic credentials in the isolated profile.

**Remaining environment limitation:** Docker Desktop failed daemon startup while removing a stale `sailor-ingest.sock` endpoint with “The file cannot be accessed by the system.” A preservation rename also failed. No Docker files were deleted, no reset was performed, and no security settings were changed. Real container Skill/Worker tests remain unrun.

Next: finish source review, rebuild/package into a new isolated output, then run native Task A/B operations and Electron resilience/DAG flows. Final source, runtime and executable fingerprints must accompany results. API/service tests, native startup, and the separate HTML prototype are not interchangeable with full application E2E.

### Final candidate DAG attempt (2026-09-16 12:51–12:57 local)

The v8 candidate reached Studio after the startup migration. The first natural-language DAG driver attempt stopped before any Task mutation because its selector assumed the workspace name was the DOM project ID. That was a driver defect and is recorded at `tmp/desktop-harness-acceptance/final-0916/evidence-dag-v8/failure.json`; no session or Provider request was created.

After correcting the driver to resolve the visible `project-a` row's real UUID, the second attempt again stopped before sending. The actual composer was visible and enabled, but the CDP text insertion helper did not observe the textarea value update within its bound. Evidence: `tmp/desktop-harness-acceptance/final-0916/evidence-dag-v8-rerun/failure.json`. This is an acceptance-driver/input-bridge failure until reproduced with a manual native action; it is not evidence that the product Task path failed. The driver is being adjusted to record and verify the input method before another run.

## Historical v5 attempt

## Scope and conclusion

This is a status record, not a production acceptance result.  No new business-flow E2E completed in this run.  The packaged Electron instance reached a visible `My Mate Studio` window and exposed CDP on loopback, but its attempted isolated profile emitted a Windows access-denied failure before the real Desktop driver was run.  Do not use this run as evidence for dual-Task continuity, workspace continuity, DAG proposal/terminal handling, or restart recovery.

## Process and isolation record

At 2026-09-16 10:13 local time, the following packaged executable was started for this attempt:

```text
C:\project\my-mate\tmp\desktop-harness-acceptance\packaged-v5\win-unpacked\My Mate.exe
```

It was started with a dedicated Chromium/Electron user-data argument targeting:

```text
C:\project\my-mate\tmp\desktop-harness-acceptance\profile-e2e-0916
```

and test-only environment variables:

```text
MY_MATE_DESKTOP_CDP_PORT=9223
MY_MATE_DESKTOP_DISABLE_GPU=1
MY_MATE_DESKTOP_STUDIO_URL=http://127.0.0.1:6374/
```

The launch created the dedicated profile's `desktop-identity.json`, `control-plane-provider-key.json`, `Cache`, `Network`, and `DevToolsActivePort` at 10:13.  The DevTools endpoint was subsequently reachable at `http://127.0.0.1:9223/json/list`.  This proves that Chromium's profile path was used for this process.

It does **not** by itself prove full service-data isolation.  The profile had not yet been inspected for a separate Desktop runtime/database root, and the existing listeners on ports 6373 and 6374 predated this attempt.  No Provider creation, deletion, test, or user-data mutation was executed after the new process was started.  The only intended test fixture would have been a disposable loopback Provider created by the existing resilience driver; that driver was never invoked.

At the time of observation, the launched browser-process PID was `46704`; seven earlier `My Mate.exe` child processes remained from a packaged-v5 launch around 09:25.  Therefore process ownership must be established by the dedicated profile/log path and timestamp, not by treating every `My Mate.exe` process as part of this attempt.

## Current runtime state

The 10:13 process and its sibling packaged-v5 processes were still reported as responding when this record was created.  There is no active E2E command or driver owned by this task.  The previous Computer Use observation call was interrupted by the parent task after it exceeded its response boundary; it performed no click, type, or mutation.

Observed local listeners before the new attempt:

```text
127.0.0.1:6373  listening
127.0.0.1:6374  listening
```

The previous local services are not attributed to the new profile.  In particular, they must not be reused as proof that the dedicated packaged instance's supervised Control Plane has started.

## Failure evidence and attribution

The dedicated process wrote the following file:

```text
tmp/desktop-harness-acceptance/packaged-v5/electron-e2e.stderr.log
```

Its first line is timestamped `10:13:14` and names PID `46704`:

```text
[46704:0916/101314.324:FATAL:mojo\public\cpp\platform\platform_channel.cc:108]
Check failed: . : Access denied. (0x5)
```

The same log immediately reports that Electron's network sandbox could not obtain access to these paths under the dedicated profile:

```text
profile-e2e-0916\Cache\Cache_Data
profile-e2e-0916\Cache\No_Vary_Search
profile-e2e-0916\Shared Dictionary
profile-e2e-0916\Network
```

The reported Windows errors are `0x5` (Access denied) and `0x3E5` (overlapped I/O in progress).  At the same time, the UI inventory exposed `My Mate.exe - Application Error` from `csrss`, showing unknown software exception `0x80000003`.

The timing, executable and new profile make the dialog strongly correlated with the 10:13 test launch.  The dialog was not acknowledged, and no Windows crash report or parent/child process relation was captured.  Consequently the exception dialog cannot be claimed as a conclusively diagnosed application defect or a confirmed exit of PID `46704`.  The durable finding is narrower: this attempt is blocked by sandbox/profile access failures in the test launch environment.

## Existing E2E evidence

The latest existing conversation resilience artifact is:

```text
output/desktop-conversation-resilience-e2e/2026-09-15T16-41-35-136Z/evidence.json
```

It is a real Electron CDP renderer run with a local slow Provider.  It passed the following phases:

1. local Provider verification;
2. a single message reached the Provider;
3. renderer WebSocket disconnect/reconnect with no duplicate Provider request.

It failed before restart recovery because the renderer refresh did not replay the in-progress `resilience-1-` content within the 45-second bound.  The evidence reports one Provider request, no completion, and `ok: false`.  It does not prove Control Plane restart recovery or competing-Continue fencing.

The historical resilience matrix contains strong deterministic/service-level coverage, including lease fencing and DAG recovery, but its Desktop workflow scenario failed on an obsolete UI selector (`switch-agent-tab` / `runs`).  Those API/service tests must not be described as a current real-window acceptance result.

There are also historical workflow screenshots and evidence under:

```text
output/desktop-workflow-production-e2e
```

They show that a prior workflow run reached reviewer rejection, human gate, completion, and final summary.  They predate the current packaged-v5 isolation attempt and do not cover the new UI changes or this launch failure.

## Acceptance matrix for this attempt

| Requirement | Result | Evidence |
| --- | --- | --- |
| Packaged-v5 launch | Partial | `My Mate Studio` was visible; PID 46704 wrote CDP/profile artifacts. |
| Dedicated Electron profile | Partial | `profile-e2e-0916` was populated; service-data isolation remains unproven. |
| Dual Task concurrent execution | Not run | Driver was not started after environment failure. |
| Workspace ownership continuity | Not run | No isolated Task was created. |
| DAG proposal through terminal state | Not run | No isolated proposal run was created. |
| Control Plane restart recovery | Not run | No safe service restart was initiated. |
| Concurrent Continue fence | Not run | No resumed turn was reached. |
| No user Provider data mutation | Passed for this attempt | No provider REST mutation was sent by this task after launch. |

## Next minimal command sequence

Do not reuse `profile-e2e-0916`: its cache/network state is tainted by the access-denied startup.  First close only the specifically identified test process tree after capturing its exit status and logs, then start packaged-v5 with a **new**, writable, single-owner profile directory and a new `MY_MATE_DESKTOP_PORT_BASE` value (for example `17000`).  Desktop derives its services as a single loopback contract: Control Plane `base`, Gateway `base + 1`, Studio `base + 2`.  The packaged runtime rejects a remote Studio URL or an override that does not match that derived Studio port.

Before starting the driver, verify all three of the following:

1. CDP port 9223 belongs to the fresh dedicated process.
2. The Desktop supervisor, not a pre-existing 6373/6374 listener, owns the Control Plane and Studio services.
3. Runtime data and service logs resolve under that fresh dedicated profile.

For a base of `17000`, pass this exact local contract to the packaged Desktop and both drivers:

```text
MY_MATE_DESKTOP_PORT_BASE=17000
MY_MATE_DESKTOP_STUDIO_URL=http://127.0.0.1:17002/
MY_MATE_DESKTOP_E2E_GATEWAY_URL=http://127.0.0.1:17001
MY_MATE_CONTROL_PLANE_URL=http://127.0.0.1:17000
```

The E2E drivers reject a remote URL, a non-loopback hostname, or a URL whose port does not match this contract.  The conversation resilience driver also refuses to create its disposable Provider fixture until the Electron preload reports all three services as `ready` and `managed` by the fresh Supervisor.

Only then run:

```text
node apps/studio/scripts/desktop-conversation-resilience-e2e.mjs
```

using the fresh profile's supervised endpoints.  Capture its new `evidence.json` and require all phases through `single_resumed_turn_completed` to pass before considering the restart/continue portion accepted.  Run the production-incident workflow driver afterward against the same fresh packaged build, with a current selector contract, to cover proposal, parallel workers, reviewer rework, human gate, and terminal rendering.
