# Studio Product and Engineering Closure

Status: implemented baseline on 2026-07-27. This document describes durable policy; generated verification evidence lives under `output/verification/`.

## Product surface

- Tasks is the default work surface. Mission and Session remain domain records, available under Advanced > Legacy records.
- The default navigation is Tasks, Scheduled, Inbox, and Advanced.
- Advanced groups authoring assets under Build, live execution under Operate, and configuration/diagnostics under System.
- Loading, empty, stale, and error are separate resource phases. Cached data remains visible when refresh fails.
- Confirmations use the Studio dialog and operational feedback uses a bounded, deduplicated feedback center.

## Design and accessibility

- Foundation tokens cover color, typography, spacing, radii, shadows, focus, motion, and z-index.
- Token extraction must preserve the verified light appearance. Dark mode is explicitly out of scope until designed and visually approved screen by screen.
- Interactive elements use a global `:focus-visible` treatment. Dialogs trap keyboard focus and dynamic status/error messages use live-region semantics.
- Visual checks must include desktop, 390 px mobile, conversation, Workflow authoring, and Runtime Graph states.

## Engineering policy

- Supported local and CI runtime: Node 22.12.x. `.nvmrc`, `.node-version`, `engines`, and CI share the same baseline.
- Worktree status is advisory. Run `npm run workspace:status` before milestone handoff; never auto-commit or discard user changes.
- Control Plane tests are discovered from `*.test.ts` and run with bounded parallelism. Performance tests run serially after warmup and use the median of batch p95 values.
- Run `npm run verification` for the release gate. It executes checks and tests, then writes their exit codes and durations into the generated SHA-, runtime-, command-, and test-inventory report; CI publishes that report for 30 days.
- Studio visual tooling owns its CDP transport and does not borrow another workspace's dependencies. `npm --prefix apps/studio run visual:matrix` is the complete visual suite when a Studio server and CDP browser are available.

## OpenClaw removal gate

Compatibility fields remain read-only until every check passes:

1. No unresolved Workflow Agent bindings.
2. Canonical Workflow records retain no compatibility fields.
3. An explicit AgentDag-only observation has run for 30 consecutive days with zero compatibility reads after its cutover timestamp.
4. A backup/restore rehearsal is recorded.
5. Creating OpenClaw Provider Connections remains disabled.

Actual compatibility reads are written to the `compatibility-telemetry` data collection with timestamp, field, kind, Workspace, and resource ID. `/api/agents` exposes recent reads and each gate result. The rehearsal endpoint is `POST /api/agents/workflow-migration/backup-restore-rehearsal`; it also appends a security audit event. Passing the canonical-data checks does not by itself authorize deleting compatibility code.

## P0-P6 Baseline: 2026-07-28

- P0-P5 are implemented and verified against the canonical AgentDag protocol.
- Lease fencing rejects writes from expired or superseded runners.
- Workflow Builder preflight validates mock input and compiles the canonical DAG without executing agents, tools, or workspace writes.
- Runtime Monitor exposes node input/output, contracts, attempts, and route decisions as human-readable evidence.
- Production session/template runs write AgentDag only. Historical RuntimeEngine/Run records remain read-only compatibility projections.
- `POST /api/runs` is retired in production (`410`); `MY_MATE_ENABLE_LEGACY_RUN_CREATION=1` is restricted to isolated historical test fixtures.
- Start the deletion gate with `POST /api/agents/workflow-migration/compatibility-observation/start` after the production desktop E2E. The durable telemetry record preserves historical totals while independently counting post-cutover reads.

## P6 Acceptance Record

- Electron production Incident E2E passed on 2026-07-28. Its canonical 11-node AgentDag reached the Human Gate, resumed, completed with an accepted Reviewer verdict, created eight observable child Agent Sessions, preserved the read-only Workspace ceiling, and produced no unexpected schedules. See `output/desktop-workflow-production-e2e/incident-evidence.json`, `17-incident-completed.png`, and `18-incident-final-summary.png`.
- Desktop recovery is supervised: My Mate restarts the Control Plane, Gateway, and Studio as one local set, while the Gateway exposes the canonical `GET /api/agent-catalog` route used by Studio. This avoids a healthy Control Plane appearing disconnected because the Studio/Gateway route was absent.
- The generated release verification passed on 2026-07-28: 142 test files and 873 test cases. See `output/verification/command-results.json` and `output/verification/verification-report.md`.
- Backup/restore rehearsal: `2026-07-28T10:27:00.332Z`.
- AgentDag-only compatibility observation began at `2026-07-28T10:28:02.613Z` with zero post-cutover reads. Compatibility readers must remain until at least `2026-08-27T10:28:02.613Z` and can only be deleted when the durable zero-read gate and all canonical-data checks are satisfied.
