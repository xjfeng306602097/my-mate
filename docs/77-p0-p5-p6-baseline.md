# P0-P5 Baseline and P6 Migration Gate

Date: 2026-08-04

## Baseline

| Phase | Status | Acceptance proof |
| --- | --- | --- |
| P0 | Complete | Canonical AgentDag edges and deterministic route evaluation; RuntimeEngine parity test. |
| P1 | Complete | Durable event sequence, node input/output evidence, route reasons, and Runtime Monitor evidence drawer. |
| P2 | Complete | Controlled loops with budgets, revision/retry origins, and Inbox escalation. |
| P3 | Complete | Checkpoint state edits, guarded resume/fork, and immutable audit evidence. |
| P4 | Complete | Editable Workflow Builder, human-facing Inspector, mock-input preflight, and publish validation. |
| P5 | Complete | Same-workflow AgentDag run comparison grid and result-oriented task surface. |

## P6 cutover

New production Session and Template execution writes only a Proposal-backed AgentDag. Direct `POST /api/runs` is retired with `410`; the only exception is the isolated historical test harness enabled with `MY_MATE_ENABLE_LEGACY_RUN_CREATION=1`.

## Production Acceptance Evidence

- Desktop production E2E passed on 2026-07-28. The Electron-driven `production-incident` scenario created and published an 11-node Workflow, confirmed its Proposal, executed the canonical AgentDag with the verified Kimi `k3` Connection, paused and resumed at a Human Gate, completed all ten executable/control nodes, and satisfied the final completion contract. The durable-run recovery pass preserved the final evidence at `output/desktop-workflow-production-e2e/incident-evidence.json`, `17-incident-completed.png`, and `18-incident-final-summary.png`.
- The scenario observed eight child Agent Sessions, read-only Workspace permission enforcement, no unexpected Schedule creation, and an accepted Reviewer verdict before final aggregation.
- A 2026-07-28 Desktop restart verified that `6372` Control Plane, `6373` Gateway, `6374` Studio, and `9223` CDP all recover together. The Gateway explicitly proxies `GET /api/agent-catalog`, keeping Studio Agent selection off the legacy `/api/agents` compatibility-read path.
- The current `npm run verification` baseline passed on 2026-08-01. It
  discovered 170 test files and 1,032 test cases. Structured command evidence
  and the generated report are in `output/verification/command-results.json`
  and `output/verification/verification-report.{json,md}`.
- A live Control Plane backup/restore rehearsal was recorded at `2026-07-28T10:27:00.332Z`.
- AgentDag generic control-flow Desktop R5 passed on 2026-08-04. The exact
  7-node, 6-Edge dynamic Proposal routed a non-Reviewer decision into a visible
  Human Gate, resumed from Studio approval without duplicating work, selected a
  specialist remediation branch, skipped both unselected siblings, and
  completed an explicit End node. Evidence is retained under
  `docs/evidence/agent-dag-control-flow-e2e-20260804/`.
- Conversation-first Task Workspace and static Electron Preview E2E passed on
  2026-08-01 for `sess_20260801T101510972Z_000_hsud4t`. Evidence in
  `output/tw01-tw04-electron-e2e-2026-08-01` covers non-index HTML, page
  interaction, reload, mobile and expanded Preview, modal/task-switch native
  surface unmounting, restart stale/reopen, `Results ready`, and Task-scoped
  notice isolation. `TW-05` supervised development-server Preview remains not
  started; the independent Luna regression remains pending because Luna is not
  currently available.

## Recovery, Retention, and Credential Evidence

- The real Electron recovery exercise passed on 2026-07-29 at
  `output/desktop-conversation-resilience-e2e/2026-07-29T02-33-17-647Z/evidence.json`.
  It physically sent a Conversation turn, disconnected the renderer, refreshed
  the page, restarted the Supervisor-managed Control Plane, automatically
  resumed from the checkpoint, rejected a competing Continue with
  `conversation_turn_in_progress`, and completed exactly one resumed Provider
  request. Screenshots and textual captures are in the same directory; the
  compositor did not produce images for the two restart-transition captures,
  so those phases retain textual evidence rather than being represented as
  screenshots.
- Conversation events now use a non-destructive hot/cold policy documented in
  `docs/83-conversation-event-retention.md`. Replay keeps sequence and
  idempotency indexes; retention gaps are explicit. Session Workspace SSE now
  respects write backpressure and sends compact invalidation events after the
  initial snapshot, addressing the observed multi-megabyte slow-client heap
  retention.
- Desktop credentials are encrypted with Electron `safeStorage`, held only in
  the main process, and injected into same-origin Studio API and WebSocket
  requests. The renderer receives configuration status only. Browser
  development mode retains its local-storage behavior.
- Real Kimi `k3` endurance runs completed with compaction evidence but did not
  reach the reported-token acceptance targets: the 1M run estimated 777,802
  input tokens and the 2M run estimated 779,939. Kimi's Coding endpoint did
  not return reported streaming usage and stopped at 14 Provider rounds, so
  both runs are capacity evidence with `reported_acceptance: blocked`, not
  false production passes. The 2M synthetic acceptance remains at
  `output/live-endurance/2026-07-29T01-54-30-787Z`.
- Kimi Provider resilience was closed on 2026-07-31 with two complete 10/10
  retry matrices for HTTP 429, 500, 502, 503, and 504. Two later live
  `k3-256k` runs each exceeded two hours, passed functional, duration,
  estimated-capacity, model-identity, and memory-stability gates, and retained
  their honest overall `blocked` status because reported streaming usage was
  unavailable. The offline memory reanalyses bind their result to the original
  reports and samples with SHA-256 hashes. See
  `docs/85-kimi-provider-resilience-and-soak.md`.

## Compatibility Observation

The durable AgentDag-only compatibility observation epoch started at `2026-07-28T10:28:02.613Z` with `agent_dag_only_observation_read_count = 0`.

Do not query legacy-compatibility projection endpoints as part of ordinary operational checks during this period. Do not remove RuntimeEngine/Run compatibility readers before `2026-08-27T10:28:02.613Z`, and only then if the durable post-cutover read count remains zero and the remaining canonical-data checks pass.

Historical RuntimeEngine/Run data remains readable. It must not be removed until all of the following are true:

1. Canonical Agent bindings and records are clean.
2. A backup/restore rehearsal is recorded.
3. `POST /api/agents/workflow-migration/compatibility-observation/start` has started the durable AgentDag-only observation epoch.
4. The epoch has lasted at least 30 days with zero compatibility reads.

Historical compatibility totals are never reset. The observation epoch maintains its own start timestamp and post-cutover read count, so pre-cutover evidence cannot produce a false failure or a false pass.
