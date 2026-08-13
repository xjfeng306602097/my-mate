# My Mate Current Status And Next Steps

Last synchronized: 2026-08-04.

This document is the concise entry point for the current repository state. The
authoritative task board and acceptance evidence live in
`docs/19-progress-tracking-checklist.md`. Historical implementation blueprints
remain useful for design context, but their unchecked boxes are not current
status unless they are also present on the `docs/19` open tracking board.

## Current Baseline

My Mate now has a complete local orchestration loop rather than a design-only
or demo-only skeleton.

The shipped baseline includes:

- Mission-first Mobile and Studio workspaces with Session as the conversation
  and audit rail.
- Planner-backed route selection, editable DAG drafts, revision comparison,
  confirmation, publishing, and strict-by-default Run creation.
- Runtime steering for pause, skip, add node, parallelism changes, and resume
  with persisted patch review and topology history.
- A HomeRail-like Manager -> Dispatcher -> Provisioner -> Runtime Worker ->
  Harness execution path, including real Docker Worker smoke coverage.
- The operator loop `doctor -> run -> supervise -> scorecard -> eval -> replay
  -> trace` through the CLI and Control Plane APIs.
- Evidence Protocol V2, provider-native evidence normalization, usage and cost
  projection, evaluation, trace, pure replay, and linked rerun.
- Deterministic shared DAG layout for authoring, comparison, runtime graph, and
  Mobile topology inspection.
- SQLite-backed production storage behind the shared storage seam.
- Multi-workspace identity, request-scoped tenant isolation, persistent RBAC,
  hash-chained audit, and registry governance proposals.
- Unified runtime observability, indexed metrics, failure aggregation, cost
  attribution, timeout compensation, cleanup-gated retry, and failure replay.
- OpenAPI-generated shared types and typed Control Plane client behavior.
- Evented Mission materialization with incremental checkpoints, event-only
  rebuild, canonical digest verification, and operator-facing status APIs.
- Credential-aware, opt-in live Provider and model-judge acceptance with
  secret-safe evidence and optional release gating.
- Workspace-scoped, multi-model Studio Provider Connections with encrypted
  managed keys or environment references, Agent Harness binding, frozen RunPlan
  snapshots, secret-safe Docker injection, and Connection-aware Doctor checks.
- HomeRail-style first-run setup with minimal model fields, automatic default
  AgentDefinition binding, and Doctor-backed Git Bash/host-shell and Docker checks.
- A governed Skill Platform with 20 bundled Core Skills, explicit and automatic
  activation, Workspace policy and lockfiles, Docker-only declared scripts,
  quarantine/signature/upgrade controls, rollback, and output verification.

## HomeRail Alignment

The P0 and P1 HomeRail alignment program is complete for the agreed scope.

| Capability | Status | Current behavior |
| --- | --- | --- |
| Route and work-package identity | Done | Canonical route identity is retained through direct template and Session launch paths. |
| Docker Worker execution | Done | Runtime jobs can be provisioned, executed, supervised, recovered, and cleaned up through Docker Workers. |
| Operator and evaluation loop | Done | Doctor, supervise, scorecard, evaluation, replay, rerun, and trace are first-class surfaces. |
| Evidence and provider adapters | Done | Codex app-server, Claude Agent SDK, Anthropic-compatible GLM, and Kimi evidence is normalized through Evidence V2. |
| Runtime graph UX | Done | Studio uses the spatial DAG as the primary Run view with deterministic Mobile fallback. |
| Recovery and operations | Done | Capacity, queueing, timeout compensation, cleanup gating, restart continuation, and failure replay are persisted and observable. |

Live provider calls and model-judge evaluation are explicit opt-in checks.
Their absence from the default deterministic test suite
does not imply that offline provider normalization is missing.

## Runnable Today

The repository supports these end-to-end flows:

1. Create or select a workspace and operate under request-scoped identity.
2. Create a Mission, clarify the brief, draft or compare routes, and confirm a
   route revision.
3. Create a strict-validated Run from a confirmed route or published template.
4. Execute locally or through provisioned Docker Runtime Workers.
5. Inspect graph progress, work packages, human gates, evidence, artifacts,
   usage, cost, trace, evaluation, and scorecard state.
6. Pause, revise, skip, add work, change parallelism, resume, cancel, recover,
   replay projections, or launch a frozen-identity failure replay.
7. Govern protected Registry changes through proposal, independent review,
   drift-safe apply, and audit evidence.
8. Configure Provider Connections in the Studio modal, add models and choose a
   default, bind versioned AgentDefinitions, and verify the selected Connection through
   Doctor before a live acceptance lane is enabled.

## Latest Closure

The formal Product Intelligence closure (`SUP-01`, `AI-01`, and `GENUI-01`) is
complete:

- A background Proactive Supervisor scans tasks for configuration blockers,
  human gates, stalled or failed Runs, missing/failed quality evidence, and
  Autopilot handoff. Alerts are durable, fingerprint-deduplicated, resolvable,
  and visible in both Tasks and Inbox.
- Every Session can own a durable Autopilot Controller with explicit mode,
  status, phase, iteration limit, runtime limit, next tick, last action,
  handoff reason, and bounded history.
- Autopilot progresses through verified start, execution supervision, required
  human gates, retry-policy-bounded failed-node retry, deterministic Scorecard
  and Evaluation, completion, pause/resume, or explicit handback.
- The production server runs a watchdog for supervision scans and active
  Autopilot controllers; explicit scan and tick APIs remain available for
  operations and deterministic tests.
- Control Plane now generates a versioned Mission UI Plan containing only
  registered component identifiers. Studio renders it through a component
  registry, ignores unknown blocks, and always restores Task Guidance as a
  fallback.
- Generated Mission Workspace blocks cover current guidance, decisions,
  progress, results, quality, repair, conversation, and advanced technical
  detail without allowing arbitrary server-supplied HTML or code.

The third Product Intelligence stage (`PX-06`, `PX-07`, and `PX-08`) is
complete:

- Settings now expresses autonomy only as `Review first`, `Assisted`, or
  `Autopilot`; users no longer configure planner or worker parameters to state
  how much control they want.
- The selected policy persists on workspace `default-agent` metadata and is
  retained locally during first-run setup or governed Registry review.
- `Review first` leads to plan inspection. `Autopilot` may auto-advance only a
  verified, routine-ready task and still passes through strict validation,
  permission, decision, and budget boundaries.
- Provider, missing-workflow, validation, stale-plan, transition, and stopped
  Run failures map to one repair recommendation using existing product and
  runtime actions.
- Completed work gains a human result-quality surface. `Trusted` requires a
  passing pipeline Scorecard plus a passing independent Evaluation for quality
  and evidence; a successful Run by itself is never enough.
- `Check quality` records both deterministic checks through the existing Run
  APIs and reloads persisted truth before updating the label.

The second Product Intelligence stage (`PX-03`, `PX-04`, and `PX-05`) is
complete:

- A deterministic Task Guidance model compresses Session, Run, decision,
  route, transition, artifact, and output state into one human phase, no more
  than three signals, and at most one recommended action.
- `Start work` advances through the existing Session message contract, so
  strict validation, audit messages, and runtime ownership remain unchanged.
- The Tasks workspace now adapts between ready, running, paused, decision,
  result, recovery, and preparation states instead of leading with a chat and
  technical cockpit.
- Conversation, planning, runtime graph, evidence, evaluation, trace, and
  replay remain available through progressive disclosure.
- Returned deliverables lead the completed state, while decisions and failures
  are raised before passive progress.
- Business-level transition failures are re-read after every recommended
  action. A successful HTTP response cannot produce a false `Started` notice
  when the Run was not created.

The first Product Intelligence stage (`PX-00`, `PX-01`, and `PX-02`) is
complete:

- The Human Surface Contract limits the default product language to Task,
  Decision, and Result; runtime and governance concepts remain available by
  progressive disclosure.
- The default Studio shell is Tasks, Inbox, Library, and Settings. Existing
  technical routes and deep links remain available under Advanced.
- The empty Tasks surface exposes one outcome-oriented input and one primary
  `Start task` action; existing plan and DAG details are collapsed.
- Inbox loads pending approvals and human-input requests, while Library offers
  published workflows as reusable task starting points.
- Setup derives Connection internals, creates or repairs `default-agent`, binds
  the selected Connection/runtime, performs a live Connection test, and only
  advances to machine checks after verification.
- Connection state remains honest: a saved configuration is not reported as
  verified, and a failed probe persists as failed.

`RT-04` structured edge conditions and failure recovery are complete:

- A bounded declarative AST evaluates lifecycle conditions, structured
  predicates, and `all`/`any`/`not` composition without script execution.
- Port and condition matching persist per-edge routing decisions for Trace,
  Replay, Runtime Graph, and scorecard evidence.
- Retry remains higher priority than recovery; a matched failure route keeps
  the Run active while preserving the source node as failed.
- A Run may complete with recovered failed nodes, while unmatched failure
  handoffs still terminate the Run.
- Runtime Graph distinguishes recovered failures and evaluated untaken edges.

Production Release Engineering (`REL-01`, `REL-02`, and `REL-03`) remains
complete:

- Runtime Worker defaults use the repository semantic version instead of
  `latest`, while explicit local and digest overrides remain supported.
- OCI labels, Worker health/registration metadata, and Doctor expose image and
  build provenance.
- PR/main CI and tag/manual release gates cover generated drift, checks, tests,
  image verification, Docker operator smoke, and restart recovery.
- The stock Worker uses `node:22-alpine`; pinned Syft/Grype produce CycloneDX
  and SARIF evidence and block Critical vulnerabilities.
- Version tags publish a provenance/SBOM-attested GHCR digest and sign it with
  GitHub OIDC/cosign; upgrade and rollback operate on digests.

## 2026-08-01 Provider Resilience Closure

- Kimi `k3-256k` transient recovery and persistent exhaustion passed all ten
  scenarios across HTTP 429, 500, 502, 503, and 504.
- Two independent live Kimi runs remained active for at least two hours, passed
  functional, model-identity, Workspace, compaction, duration, estimated
  capacity, and offline memory-stability gates. Their overall status remains
  honestly `blocked` because the endpoint did not return Provider-reported
  streaming input usage; estimated usage is not promoted to reported
  acceptance.
- Historical soak samples can be re-evaluated without a paid Provider call via
  `npm run long-task:memory-reanalyze -- <evidence-directory>`. The derived
  report records source SHA-256 hashes and uses the production classifier.
- Provider retry, Docker interruption recovery, durable TaskCheckpoint resume,
  canonical AgentDag UI progress, and Codex task-level credential precedence
  have focused regression coverage.
- Root `npm run check` and `npm test` pass on Node 22.12.0. See
  `docs/85-kimi-provider-resilience-and-soak.md`.
- Studio visual closure is also recorded: pending Change Set load, refresh
  persistence, Change Set switching, and completed Agent DAG Activity rendering
  were verified in the running local Studio with zero browser error/warning
  entries. Evidence is indexed as
  `studio-closure-visual-2026-08-01`.

## 2026-08-01 Conversation-First Task Workspace Closure

The Conversation-first Task Workspace and static Electron Preview are complete
for `TW-01` through `TW-04`.

- A real Desktop E2E ran Task `sess_20260801T101510972Z_000_hsud4t`; its
  screenshots and captures are retained in
  `output/tw01-tw04-electron-e2e-2026-08-01`.
- The evidence covers a non-index HTML Preview, page interaction, reload,
  desktop/mobile viewport switching, expanded Preview, modal and task-switch
  native-surface unmounting, stale-after-restart behavior followed by explicit
  reopen, completed `Results ready` guidance, and Task-scoped notice isolation.
- The latest `npm run verification` discovered 170 test files and 1,032 test
  cases. The independent report is
  `output/verification/verification-report.md`.
- `TW-05`, supervised development-server Preview, has not started. The Luna
  model is currently unavailable, so its independent regression remains
  pending and is not represented as a passed acceptance lane.

## 2026-08-04 AgentDag Generic Control-Flow Closure

Generic AgentDag control flow and its real Desktop acceptance are complete.

- Entry policy and outcome routing are independent of Agent names and Reviewer
  role.
- Any Agent can select explicit Edges through a structured `outcome_path`.
- `blocked` routes remain explicit; an unrouted Human Gate waits without
  prematurely skipping downstream nodes.
- R5 passed through a 7-node, 6-Edge Proposal, visible Human Gate pause, Studio
  approval, specialist remediation branch, and explicit End node without an
  extra conversation message.
- Evidence: `docs/evidence/agent-dag-control-flow-e2e-20260804/r5-evidence.md`.
- Verification: Control Plane check, `70/70`, `22/22`, and Studio check passed.

## Remaining Work

The remaining open board is now product intelligence and productization rather
than the original HomeRail alignment or runtime-semantic closure.

### Product Intelligence

The Human Surface Contract and the formal Autopilot, Generated UI, and
Proactive Supervision initiatives are complete. Long-term memory M1-M7 now
includes canonical records, governed tools, frozen Session snapshots,
historical recall, durable continuation checkpoints, hybrid lexical/semantic
retrieval, optional MemPalace integration, model-assisted full-turn extraction,
governed mutation semantics, server-side automatic recall, and unified
Conversation intent routing. The next mainline is proactive reusable
recommendations and guided onboarding while preserving the contract established
by `PX-00`.

### Mobile Productization

These items remain explicitly deferred in the authoritative tracking board:

- `MOB-01`: push notifications for approvals, human input, and Mission events.
- `MOB-02`: production login, identity provider integration, secure credential
  storage, token refresh/expiry, and account recovery. Workspace switching,
  members, roles, and audit already exist and should not be rebuilt.
- `MOB-03`: offline and degraded-network behavior for key Mission workflows.

## Recommended Execution Order

1. Continue the Product Intelligence program with task memory, proactive
   reusable recommendations, and guided onboarding.
2. Continue Mobile productization without rebuilding existing workspace
   identity and governance capabilities.
3. Extend Studio authoring only from validated operator workflows and keep it
   behind progressive disclosure.

## Verification Snapshot

Verified baseline and historical closure evidence:

- Studio static checks after the `PX-00 -> PX-02` closure
- fresh-browser default Tasks, Inbox, Library, Settings, Advanced, and Setup
  interaction checks
- 390 x 844 responsive validation with no page-level horizontal overflow and
  one visible new-task entry
- fresh-browser console validation with no errors
- six deterministic Task Guidance state and directive tests
- real local `Start work` interaction against a no-template environment,
  verifying that the backend refusal becomes `Needs attention` and never a
  false success notice
- seven focused Autonomy, Repair Guidance, and Result Quality projection tests
- three additional Task Guidance composition tests for Review first, missing
  quality evidence, and repair priority
- browser persistence of `Review first -> Assisted` on workspace
  `default-agent.metadata.product_autonomy_mode`
- browser repair routing from a blocked task to simplified Settings
- focused Control Plane integration for durable alert deduplication, strict
  Autopilot Run creation, and whitelist-only Mission UI Plan generation
- full API Gateway suite with explicit Supervision and Autopilot route coverage
- generated OpenAPI/shared-type drift checks for alerts, controllers, and UI
  plans
- `npm run check`
- focused Control Plane Mission materializer module and HTTP integration tests
- API Gateway, CLI, Runtime Worker, Mobile, shared-types, and execution-adapter
  package tests
- representative full Session create, plan, and linked-Run API integration
- credential-free `npm run live:acceptance` safety run (`skipped`, no model call)
- real Codex app-server workspace/tool/usage acceptance (passed)
- real GLM 5.2 Agent SDK host and Docker workspace/tool/usage acceptance
  (passed with verified TLS)
- Runtime Worker image build, Codex binary, and app-server JSON-RPC handshake
- credential-free Docker Agent Harness behavior (`unavailable`, not recorded as passed)
- LIVE-01 result validation against its JSON Schema
- actionlint `1.7.12` over `.github/workflows`

The root `npm test` aggregate passed on 2026-08-01, including Shared Types,
Runtime Worker, Control Plane, API Gateway, CLI, and Mobile. The Control Plane
runner now uses bounded per-file parallelism and a serial performance lane, so
the former six-minute single-process limitation no longer applies.

The default Runtime Worker live-provider test remains skipped unless its
explicit opt-in environment is configured.

## Related Documents

- `docs/19-progress-tracking-checklist.md`
- `docs/22-homerail-like-runtime-architecture.md`
- `docs/23-homerail-like-runtime-rewrite-checklist.md`
- `docs/24-homerail-like-runtime-contract-v1.md`
- `docs/27-p0-p1-implementation-blueprint.md`
- `docs/29-data-03-registry-governance.md`
- `docs/30-obs-02-cost-attribution.md`
- `docs/31-oc-02-timeout-compensation-failure-replay.md`
- `docs/32-runtime-worker-release-engineering.md`
- `docs/33-rt-04-structured-edge-conditions-and-failure-recovery.md`
- `docs/34-rt-05-rt-06-stu-04-runtime-and-authoring-closure.md`
- `docs/35-mw-04-live-01-materializer-and-live-acceptance-closure.md`
- `docs/36-product-intelligence-human-surface-contract.md`
- `docs/88-account-handoff-conversation-task-preview-2026-08-01.md`

## Artifact Worker completion update (2026-07-17)

The unified Artifact Worker now produces and converts verified PDF, DOCX,
PPTX, and XLSX files in a pinned, network-disabled Docker image. Conversation
creates a T2 one-time Desktop approval action before execution, mounts source
input read-only, accepts output only from `/output`, validates file signatures,
package structure, digest, and format-library reopen, and persists a PDF
preview plus real download. See `docs/65-artifact-worker.md`.
# M6 completion update (2026-07-16)

Long-term memory M1-M6 is now implemented end to end. M6 adds the Memory Center and Inbox review surface, background extraction, Project snapshot extension, lifecycle/retention maintenance, JSON/JSONL import/export, Provider Connection-backed embeddings, observability, Gateway/OpenAPI contracts, and responsive browser acceptance. See `docs/57-memory-center-lifecycle-and-background-review.md`.

# M7 completion update (2026-07-16)

M7 adds a configurable Memory Intelligence model, model-assisted full-turn extraction, governed create/update/supersede/delete/ignore semantics, server-side scoped automatic recall, one structured Conversation Intent Router, built-in quality metrics, complete settings/observability contracts, and Studio controls. See `docs/58-memory-intelligence-and-intent-routing.md`.

# M8 completion update (2026-07-16)

M8 adds AES-256-GCM Private Memory encryption and migration, normal-only knowledge projection cleanup, generation-aware recall caching, independent multi-Workspace maintenance, explainable current-Task recommendations, privacy-safe proactive alerts, expanded intent and Memory-operation quality gates, and complete Studio/API/OpenAPI observability. See `docs/59-memory-production-hardening-and-proactive-reuse.md`.

# M9 completion update (2026-07-17)

M9 completes the Memory activation and feedback milestone: immutable encrypted per-turn Memory context evidence, retry/continuation reuse, session-only recommendation overlays, user feedback and suppression, optional guided onboarding, bounded feedback reranking, and explicitly non-causal effectiveness correlation. Task recommendation actions update locally without rebuilding the Task workspace. It preserves the frozen Core Memory snapshot and does not autonomously scan local files. See `docs/60-m9-memory-activation-feedback-and-guided-onboarding.md`.

# M10 completion update (2026-07-17)

M10 completes Memory operational security and recovery: envelope encryption with Workspace data keys, full Private surface rotation, hard purge and cryptographic erasure, passphrase-encrypted logical backup/restore, explicit retention execution, integrity scanning, managed API permissions, and Studio controls. See `docs/61-m10-memory-operational-security-and-recovery.md`.

# M11 completion update (2026-07-17)

M11 completes controlled collaborative Memory and external knowledge synchronization: Team and Organization collections, pinned or follow-latest cross-Workspace projections, read-only or suggest-changes governance, explicit conflict resolution, Push ingestion, MCP pull sync, source cursors and bindings, and Studio collaboration controls. Private and restricted Memory remains unshareable, receiving Workspaces never gain a second canonical copy, and local edits are never overwritten silently. See `docs/62-m11-collaborative-memory-and-external-sync.md`.

# M12 completion update (2026-07-17)

M12 adds a versioned Executable Skill Host with progressive model discovery, exact instruction loading, declared-resource access, post-load tool narrowing, compatibility checks, secure local installation, enable/disable and reload controls, invocation lineage, Studio management, APIs, OpenAPI contracts, and the bundled `web-research` acceptance package. Skill package code is never executed; side effects remain governed by existing Capability, MCP, Desktop approval, and Worker boundaries. See `docs/63-m12-executable-skill-host.md`.

# M13-M17 Skill Platform completion (2026-07-17)

M13-M17 add governed auto/explicit activation, Workspace profiles and lockfiles,
20 bundled Core Skills, Docker Worker-only declared scripts behind Desktop
approval, Hermes compatibility inspection, marketplace quarantine and Ed25519
verification, provenance-preserving version rollback, explicit permission-delta
approval, invocation/output evaluation, observability, and the Studio Skills
management surface. Binary DOCX/PDF/PPTX generation remains an Artifact Worker
adapter concern rather than being implied by package availability. See
`docs/64-m13-m17-skill-platform.md`.

# M18-M21 productization completion (2026-07-17)

Desktop Production Release, packaged local runtime productization, Artifact
history/live-acceptance closure, and User Cron with in-app notifications are
complete. The packaged runtime defaults to a persistent in-process SQLite
backend, performs verified file-JSON migration with backup, and starts compiled
Control Plane, Gateway, and Studio services from the Electron release.

The Windows installer, blockmap, update metadata, and SHA256 manifest are under
`apps/desktop/release`. Root checks/tests and packaged desktop/narrow-width
acceptance pass. External messaging channels and the later
voice/meeting/smart-home/media expansion remain deferred. See
`docs/67-m18-m21-productization-roadmap.md` and the completed items at the end
of `docs/19-progress-tracking-checklist.md`.

# Multi-Agent and durable DAG completion (2026-07-18)

The Agent V2 registry now includes explicit Roles and version-pinned Teams.
Main Agent delegation is projected into durable Agent DAG, Task, Run, Result,
Artifact reference, and idempotent protocol-message records. Execution enforces
bounded concurrency, delegation depth, reserved tool/runtime budgets,
permission intersection, Reviewer verdicts, parent-child AgentRun lineage,
AbortSignal cancellation cascade, and failed-node recovery with incrementing
attempts. Studio now provides Agent and Team creation plus DAG authoring,
execution, protocol inspection, cancellation, and real retry controls.

Legacy Workflow `agent_profile` values are retained only as compatibility
metadata while persisted nodes are backfilled with schema-v2
`AgentBindingSnapshot` values. Removal is intentionally blocked until every
Workspace reports zero unresolved migration nodes. See
`docs/68-agent-and-cron-v2.md`.
