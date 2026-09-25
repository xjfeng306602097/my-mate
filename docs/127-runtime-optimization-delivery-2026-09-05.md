# Runtime Optimization Delivery

Date: 2026-09-06
Status: Local implementation and verification complete for the current optimization batch; production evidence pending
Owner: Main reviewer; implementation delegated to Terra agents

## Scope And Review Corrections

This work follows the architecture review of the current working tree and
complements docs/122 and docs/126. Existing uncommitted work is preserved.
There is no new runtime, scheduler, database dependency, or public execution mode.

The previous review contained hypotheses that must not be treated as proven bugs:

- Shared JavaScript object mutation does not by itself prove a lost update.
  The existing synchronous transaction and fencing paths must be tested first.
- Storage auto-migration fallback already logs an error and records a migration
  state. Fail-closed startup is a deliberate behavior change, not a missing log.
- The duplicate provider loops are streaming and non-streaming conversation
  execution; the earlier line 1691 reference was not the second agent loop.
- SubagentProvider already exposes spawn, followup, interrupt, list, and
  capabilities. Keep and verify that implementation rather than adding another.
- Skill packages remain cached after discovery and their files remain the
  content source. The catalog now adds a measured relational identity index;
  it does not copy package contents into SQLite.
- Custom in-process plugins currently require explicit enabling. Restricting
  their execution boundary is hardening and requires compatibility guidance.

## Delivery Board

| ID | Scope | Owner | Status | Acceptance |
| --- | --- | --- | --- | --- |
| OPT-01 | DAG concurrency, total-run admission, and sibling failure cleanup | Terra: dag_concurrency | Done | Pool reservations prevent excess AgentRuns; fatal sibling rejection aborts and drains the pool before lease release. Routing 12/12 and long-task multi-agent 5/5. |
| OPT-02 | Storage migration fail-closed startup | Terra: storage_memory | Done | Failed automatic migration returns `storage_migration_incomplete`; explicit file-json recovery remains usable. Fresh-install/storage E2E 4/4. |
| OPT-03 | Memory recall availability and evidence | Terra: storage_memory | Done | `not_requested`, `empty`, `available`, and `unavailable` are distinct; evidence carries a sanitized status/error. Memory M8 8/8. |
| OPT-04 | Plugin process trust boundary | Terra: loop_plugin | Done | Non-bundled Control Plane plugins require exact trusted IDs; bundled behavior remains unchanged. Plugin host 1/1. |
| OPT-05 | Shared provider loop policy | Terra: loop_plugin | Done | Streaming/non-streaming continuation decisions share one policy while transport remains separate. Agent loop 24/24; provider 37/37. |
| OPT-06 | Skill execution identity and catalog review | Terra: storage_memory | Done | Loaded invocation, resource, and script paths require matching version/digest and skill identity. Skill Host 16/16. |
| OPT-07 | Existing SubagentProvider contract | Main reviewer | Done | Existing spawn, batch join, followup, interrupt, and capability tests pass; no second lifecycle. Subagent suite 7/7. |
| OPT-08 | Integration review and delivery evidence | Main reviewer | Done | Targeted integration 116/116, Control Plane TypeScript check passed, and diff check passed. |

## Working Rules

Terra agents own separate implementation areas. Changes to conversation-provider.ts
are coordinated by hunk: Memory context/evidence belongs to OPT-03, loop policy to
OPT-05. Main review owns this document and final integration. No blanket staging,
reset, migration of live data, or provider-paid workload is needed for this batch.

Tests use the repository's isolated data roots and Node 22 SQLite flag. Each
change must have a behavioral regression, not only a structural assertion. A
passing fixture test is not live-provider, Docker, or restart acceptance.

## Verification

- Baseline: `npm --prefix services/control-plane run check` passed.
- Integration: selected Control Plane suites passed 116/116, including DAG routing,
  long-task multi-agent scenarios, Memory, Skill Host, storage migration,
  plugin trust, Conversation Agent loop, and SubagentProvider.
- Final check: `npm --prefix services/control-plane run check` passed;
  `git diff --check` passed.

## Next Priority

The next optimization cycle is **long-task and multi-agent reliability**. The
first candidates are process restart during an active parallel DAG, durable
attempt/receipt recovery for side effects, and cross-process authority fencing.
Provider-paid live acceptance and broad Skill catalog storage changes remain
out of scope until those reliability gates have evidence.

## Reliability Cycle 2

| ID | Scope | Owner | Status | Acceptance |
| --- | --- | --- | --- | --- |
| REL-01 | Active parallel DAG process restart and continuation | Terra: dag_concurrency | Done | Added a real child-process SIGKILL regression. A completed branch runs once, an interrupted branch resumes once after lease expiry, the join completes, and stale lease writes are fenced. |
| REL-02 | Side-effect receipt and unknown-outcome recovery | Terra: loop_plugin | Done | Persisted running intents for Conversation Actions and Workspace operations are normalized to `unknown` after restart. Matching idempotency keys fail closed with `idempotency_action_unknown` or `workspace_operation_unknown`; no automatic side-effect replay. |
| REL-03 | Cross-process workflow authority fencing | Terra: loop_plugin | Done | File and relational authority tests verify takeover generation advancement and rejection of stale owner heartbeat/state/event/release writes. |
| REL-04 | Integration evidence | Main reviewer | Done | Focused reliability suites pass, Control Plane TypeScript check passes, and `git diff --check` passes. |

### Reliability Evidence

- `test/agent-dag-restart-process.test.ts`: 1/1 passed. The fixture starts two
  parallel branches in a real child process, kills the owner, recovers in a new
  process, and verifies no duplicate completed evidence.
- `test/workflow-authority-store.test.ts`, `test/execution-authority.test.ts`,
  `test/rerun-authority.test.ts`, and `test/runtime-recovery-oc02.test.ts`:
  8/8 passed.
- `test/conversation-coding-workspace.test.ts`: 31/31 passed, including the
  recovered Workspace intent and unknown Conversation Action regressions.
- `npm --prefix services/control-plane run check` passed and `git diff --check`
  passed.

The cycle did not add a second scheduler or receipt store. Existing replay,
compensation, lease, and authority stores cover the
remaining runtime contracts; new work should start with an observed failure.

### Reliability Cycle 2 Follow-up: Bounded Spool Gap Recovery

Worker event and evidence cursors already reject out-of-order messages and
force a reconnect so the worker can replay its durable local spool. The
Control Plane spool now also bounds that recovery: after the configured
`MY_MATE_RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS` (default `5`) the undeliverable
gap record is quarantined with a durable reason. Recovery then remains
replay-only and visible to the existing quarantine inspection path rather than
reconnecting a Worker forever. This is a local fault-injection guarantee, not
evidence that a Docker Worker survives a long-duration restart campaign.

Focused evidence: `test/runtime-worker-message-spool.test.ts` and
`test/runtime-worker-hub.test.ts` pass 12/12, including the bounded gap
quarantine regression. The outstanding release evidence remains a real Docker
SIGKILL/restart endurance run and production observation of reconnect-grace,
quarantine, and pending-spool depth.

## Reliability Cycle 3: Unknown Outcome Reconciliation

The unknown-outcome boundary is now a real Human reconciliation flow rather
than an error-only stop. Recovered Conversation Actions and Workspace ledger
intents are projected into `GET /api/approvals`. An operator must submit an
explicit `succeeded` or `failed` decision through
`POST /api/approvals/:approvalId/reconcile`; the target must still be
`unknown`, and the decision is persisted with response evidence plus a
conversation audit event. A second reconciliation or an invalid outcome is
rejected, and idempotent retry remains blocked until the decision is durable.

Focused evidence: `test/conversation-coding-workspace.test.ts` passes 35/35,
including direct reconciliation and HTTP Human Gate flow. The Control Plane
TypeScript check and `git diff --check` pass.

## Agent Loop Consolidation

The streaming and non-streaming provider transports still remain separate, but
their shared round state is now explicit. `conversation-provider.ts` uses one
round accounting helper for usage, token budget consumption, response identity,
reasoning metrics, finish reason, and context token state. The two loops also
share one tool-call observation helper for repeated-call detection and Desktop
launch counting. This removes duplicated policy logic while preserving each
transport's parsing and delta callbacks.

Evidence: `test/conversation-agent-loop.test.ts` and
`test/conversation-provider.test.ts` pass, the Control Plane TypeScript check
passes, and `git diff --check` passes. A full transport rewrite remains out of
scope until a concrete behavioral difference justifies it.

## Skill Catalog Relational Index Slice

The Skill catalog now has a durable relational identity index in
`skill_package_catalog`. `SkillHost.discover()` records each valid package's
workspace, version, source/trust, package and manifest paths, instruction and
manifest byte digests, declared resources/scripts, and discovery/install
timestamps. Installing a replacement also indexes the retained version
snapshot, so rollback history remains queryable after compatibility JSON files
are removed. SQLite stores identity and declarations only; resource, script,
and instruction content continues to load from the validated package root.

The manifest digest uses the original manifest bytes, matching the existing
Skill lockfile contract and detecting formatting or undeclared-file changes.
The relational primary gate requires `skill_package_catalog`, and the adapter
supports filtered reads by workspace and Skill. Focused evidence:
`test/skill-host.test.ts` passes 16/16, registry relational suites pass 4/4,
including catalog count, digest, resource, script parity, and stable discovery
timestamps after cutover;
`npm --prefix services/control-plane run check` and `git diff --check` pass.

## Follow-up Slices

Registry plugin mutation routes (`list`, `reload`, `enable`, `disable`) now
live in `routes/registry-plugin-routes.ts` with explicit plugin-host and
parameter-parser dependencies; the public API contract is unchanged. The
relational workflow event cursor writer also rejects run/node identity drift
and merges stale writes monotonically so a late process cannot lower a
sequence or erase terminal/idempotency facts. Skill package catalog queries
accept an optional exact version and order history numerically (`10.0.0`
after `2.0.0`), matching version rollback semantics.

Focused evidence: Registry plugin routes `3/3`, workflow cursor cutover
regression `2/2`, Skill Host plus registry cutover `17/17`; Control Plane
typecheck and `git diff --check` pass. Production retention, purge, and live
provider evidence remain outside these local slices.

## Current Optimization Batch: Items 1-6

### 1. Long-task and multi-agent reliability

The local reliability slice now covers active parallel DAG recovery across a
real child-process restart, workflow authority fencing, unknown-outcome
reconciliation, and bounded Runtime Worker spool poison/gap quarantine. The
focused restart, authority, reconciliation, Hub, and spool suites pass.
A bounded Docker Worker SIGKILL E2E now passes after fixing success handoffs
that previously preceded Human Gate approval. The downstream node stays
pending and timeout compensation releases the failed job's resources. Docker
SIGKILL endurance, long-duration lease-expiry soak, and production
reconnect/quarantine metrics remain pending. See the detailed scope and
remaining acceptance work in
[the September 6 E2E report](evidence/runtime-production-e2e-20260906.md).
The [follow-up verification](evidence/runtime-production-e2e-followup-20260906.md)
records the HTTP smoke fix, browser journeys and full release-image build limits.

### 2. Control Plane route split

Agent DAG, event, session, workflow-run, planner, internal-ops, proposal, and
schedule route modules are registered with explicit dependencies. Schedule
CRUD/run behavior is covered by focused tests and the public API remains
unchanged. `app.ts` still contains substantial legacy handlers, so RS-P1-04
remains In progress until the file is reduced to dependency assembly and the
remaining Registry/Governance/Memory/Supervisor handlers are extracted.

### 3. Deterministic evaluator and acceptance gate

The deterministic evaluator has explicit descriptor identity and optional
binding fingerprinting. Evaluation reuse is invalidated when evidence,
evaluator version, prompt version, provider/model, or binding fingerprint
changes. Evaluator failures persist `quality_verdict: error`; deterministic
and evaluator failure regressions pass. No paid Provider request was made.

### 4. Compatibility observation and deletion gate

The compatibility inventory now validates every legacy read surface and the
durable telemetry exposes a deletion gate requiring a complete inventory, a
30-day zero-read AgentDag-only observation window, and a backup/restore
rehearsal. The gate is testable and currently not ready; compatibility readers
must remain until the production observation window is complete.

### 5. Relational storage cutover

The relational cutover coordinator, domain capability checks, shadow parity,
rollback protection, and startup fail-closed gate are implemented for the
covered domains. Focused cutover/runtime-gate suites pass, including refusal
of incompatible primary state, torn mirrors, active leases, and non-SQLite
sources. Full production backup/restore and schema-v1 Desktop upgrade evidence
remain pending.

### 6. Execution effectiveness and routing

Direct, Delegated, and Workflow comparison now reports success, rework,
duration, token, intervention, and exit-reason metrics. A deterministic,
provider-free fixture and a data-quality gate require complete terminal samples
for every route before routing experiments are eligible. The routing policy
remains `observe_only`; real production samples are still required before any
automatic routing change.

### Verification for this batch

- Evaluator and execution-effectiveness focused tests: 11/11 passed.
- Reliability, schedule, spool, and restart focused tests: 13/13 passed.
- Compatibility and relational cutover/runtime-gate tests: 15/15 passed.
- `npm --prefix services/control-plane run check` passed.
- `git diff --check` passed.

The Agent Loop policy also canonicalizes tool-call arguments before repetition
counting. Equivalent calls with different object key order now share the same
bounded invalid-argument/repetition fuse in both transport loops, while
streaming and non-streaming parsing remain separate. The combined focused
conversation suites pass 64/64; no live Provider request was needed.
