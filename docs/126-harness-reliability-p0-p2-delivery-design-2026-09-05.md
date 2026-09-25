# Harness Reliability P0-P2 Delivery Design

Date: 2026-09-05
Status: Implementation-ready design; release completion is still gate-driven

This is the delivery design for the unresolved harness-hardening P0-P2 work.
It complements, rather than replaces, the historical roadmap in `docs/122`
and the independent findings in `docs/125`.

## Decision

Keep `AgentDag` as the only workflow state machine. The Control Plane remains
the authority for identity, permission, checkpoints, Activity projection, and
durable state. Provider/model execution for opted-in DAG turns moves to a real
Runtime Worker conversation-turn protocol. An in-process call to
`streamSessionConversationTurn` must never be labelled Worker execution.

The Worker is an execution domain, not a second orchestrator: it cannot create
workflows, authorize tools, or write Control Plane records directly.

```mermaid
sequenceDiagram
  participant Studio
  participant CP as Control Plane
  participant Worker as Runtime Worker
  participant Provider
  Studio->>CP: send or resume (idempotency key)
  CP->>CP: persist intent and acquire fences
  CP-->>Studio: 202 and live Activity event
  CP->>Worker: immutable conversation-turn job
  Worker->>Provider: streaming model request
  Provider-->>Worker: delta, tool call, final result
  Worker-->>CP: ordered, durably-acked turn events
  CP->>CP: append event, checkpoint, Activity projection
  Worker->>CP: tool execution request (when needed)
  CP-->>Worker: durable result or human gate
  CP-->>Studio: SSE delta and workflow status
```

## Priority Scope

| Priority | Scope |
| --- | --- |
| P0 | Correctness/security: Worker boundary, delta persistence, exact-model provider acceptance, checkpoint resume, egress/auth/secrets, release contracts. |
| P1 | Recovery/data/operations: spool correctness, storage parity and retention, authority/taxonomy convergence, metrics and CI quality. |
| P2 | Controlled debt removal and product reach: compatibility deletion, capability enforcement, module/SDK migration, templates. |

## Invariants

| Invariant | Enforcement | On failure |
| --- | --- | --- |
| One active executor per workflow. | Persisted authority fence checked on every write. | Reject stale writer; keep work resumable. |
| One durable turn intent per request. | Turn lease plus idempotency record. | Return the existing operation/result. |
| Only durable events reach Studio. | Manager acks after append transaction commits. | Worker retries; duplicate folds by event id. |
| Per-turn ordering is monotonic. | Cursor per `turn_id` and channel. | Block terminal projection; replay the gap. |
| Unknown side effects are never replayed. | Action class plus receipt. | `waiting_human`, not automatic retry. |
| Binding verification is exact. | Dispatch-time tuple validation. | Reject before child turn creation. |
| An allowlist has network enforcement. | Network-policy admission. | Refuse Worker startup. |
| Terminal state is monotonic. | Shared lifecycle guard at every save path. | Invariant incident; no overwrite. |

No design can honestly guarantee zero defects. These invariants, fault
injection tests, and phased default switches make a regression release-blocking
instead of relying on manual observation.

## P0

### P0-1: Real Conversation-Turn Worker Boundary

The present boundary config correctly fails closed when Worker mode is
requested without a compatible dispatcher, but the Worker protocol only accepts
`RuntimeWorkerJob`; it cannot execute `ConversationStreamTurnInput`.

Add a versioned `ConversationTurnJob` to `packages/shared-types` and add it to
the existing Worker websocket protocol, not a parallel queue:

```ts
type ConversationTurnJob = {
  protocol_version: 1;
  job_id: string;
  turn_id: string;
  workflow_run_id: string;
  dag_id: string;
  node_id: string;
  attempt_id: string;
  session_id: string;
  binding_snapshot: AgentBindingSnapshot;
  provider_request: RedactedProviderRequest;
  tool_manifest: ToolManifest[];
  checkpoint_id: string | null;
  execution_fence: { authority_token: number; turn_lease_id: string };
  deadline_at: string;
};
```

The job excludes persistent provider secrets, raw prior reasoning, and
authority to write Control Plane records. Prefer a Control Plane provider proxy
so credentials never leave it. If an adapter requires direct credentials, issue
an audience-bound, one-turn bundle that expires at `deadline_at`, is never
persisted, and is redacted from evidence.

Worker messages are `turn.started`, `turn.delta`, `turn.tool_call`,
`turn.tool_result_needed`, `turn.checkpoint`, `turn.completed`, and
`turn.failed`. Each has `message_id`, `turn_id`, `job_id`, `channel`, and a
strictly increasing channel sequence. `turn.completed` carries a digest of the
normalized streamed content; the manager verifies it before terminal
projection.

Tool calls remain a Control Plane RPC. It checks the immutable manifest,
desktop/workspace authorization, action idempotency key, and execution fence;
only then does it return a durable receipt. This prohibits arbitrary Worker
tools and retrying a write tool after reconnect.

`WorkerAgentTurnDispatcher` declares `executionBoundary: "runtime-worker"`
only after Worker registration has negotiated protocol v1 and all mandatory
capabilities. The in-process dispatcher remains explicit and is never a
fallback for a Worker-required attempt.

Migration: land types/fake Worker/fixtures with routing off; enable an explicit
workspace-agent allowlist with read-only tools; then streaming, tool RPC, and
scoped workspace writes; finally switch the default only after every supported
provider family passes the release gate. Persist the selected boundary on the
attempt. A Worker fault checkpoints as resumable; only an audited new attempt
may switch to in-process mode.

Required tests: disconnect after every event kind; kill before/after a write
tool receipt; stale fence delivery; missing capability rejection; fake Worker
equivalence with the current `ConversationStreamTurnResult` projection.

### P0-2: Delta, Conversation, and Activity Projection

Provider deltas are durable facts, not UI fragments. Persist
`conversation.delta` before SSE with identity
`(turn_id, provider_item_id, content_kind, sequence)`. On a completed item,
append only text not already represented by deltas. Persist `thinking` with the
existing visibility policy; it must not silently replace final output.

The existing Codex adapter work covers immediate adapter emission. Complete the
path by routing in-process and Worker events through one projector and adding
`source: provider | synthetic` plus `delivery: live | replayed` to evidence.
Studio shows an append-only waterfall per turn; the compact workflow card links
to it. Completed-only providers remain supported.

Required tests: Unicode/code-fence split deltas, duplicate completion, cursor
reconnect, partial output followed by provider error, historical completed-only
sessions.

### P0-3: Provider Acceptance Is a Binding Contract

Store verification against this normalized tuple:

`connection_id + endpoint/protocol fingerprint + model_id + tool-schema fingerprint + probe version`.

The probe makes a real two-stage exchange: harmless declared tool, provider
tool call, deterministic local result, provider continuation, final answer.
It records first token, continuation, completion, and normalized failures. A
reachable connection is not verified for another model.

Changing endpoint, protocol, credential reference, model, tool format, or
probe version invalidates matching verification atomically. Existing attempts
finish from their binding snapshot; new attempts fail closed. “Repair all” is a
durable batch operation with an itemized result and `provider.binding_changed`
Activity events. Per-agent repair remains available. No automatic model swap.

### P0-4: Async Checkpoint Resume and Visible Replay

Resume is an operation resource. The endpoint returns
`202 { operation_id, checkpoint_id, status }` only after it persists the
request id and observes/acquires the turn lease. Repeating a request id returns
the same operation. SSE and Activity report progress; no gateway request waits
for provider completion.

| Action | Resume behavior |
| --- | --- |
| Verified pure read | Reuse as synthetic tool history. |
| Idempotent external write with receipt | Query receipt; never blindly replay. |
| Unknown/non-idempotent effect | Stop at a human gate. |

Persist `continuation_mode: native | synthetic_replay`, reused action IDs,
source checkpoint, and provider message-format version. Adapter-owned format
conversion produces required provider fields, including DeepSeek
`reasoning_content`, with round-trip fixtures per adapter. The current `202`
resume path, turn lease, read-only reuse, and synthetic history remain; this
batch only adds durable provenance and Activity projection without changing old
checkpoint interpretation.

### P0-5: Security Admission

The Node `fetch` guard is defense in depth; child processes can bypass it, so
it cannot justify an `allowlist` label. Replace ambiguous modes:

| Mode | Admission | Enforcement |
| --- | --- | --- |
| `none` | none | Docker `--network none`. |
| `proxy_allowlist` | authenticated egress-proxy policy ID | Worker reaches only proxy; proxy resolves and filters destination. |
| `unrestricted` | production acknowledgement plus audit reason | dedicated Worker network and visible risk status. |

Host/port lists are proxy policy data. The proxy resolves destinations itself,
rejects private/reserved/rebinding targets, checks host and IP at connect time,
and records redacted allow/deny decisions. Proxy unavailability is admission
failure, never a downgrade to bridge networking. Retain Worker fetch checks as
defense in depth.

Request identity becomes fail-closed: missing internal secret rejects
startup/request unless `MY_MATE_ALLOW_DEV_IDENTITY=1` is explicitly set in a
non-production environment. MCP secrets adopt the provider-secret required
minimum-length master-key policy. Desktop bootstrap must only set the dev flag
for development, never packaged production.

### P0-6: Contract and Release Gate

Add one `harness-contract` fixture suite shared by Control Plane, Worker,
Gateway, and Studio. It checks protocol schema/version negotiation, meaningful
OpenAPI response schemas, SDK deserialization of Studio data, and all P0
lifecycle/error/idempotency paths. CI runs unit and contract tests, Worker
crash/replay integration, and deterministic-provider browser E2E. Live provider
tests are budgeted compatibility evidence, not the release oracle.

## P1

### P1-1: Delivery Spool and Recovery

Partition spool records by `worker_id/job_id` and order by
`channel, sequence, message_id`, never wall-clock timestamp. Evidence and event
channels both maintain cursors and reject gaps. A gap has a bounded replay
deadline; expiry checkpoints/quarantines that job with an operator action,
rather than permanently poisoning a Worker.

Wrap `persistWorkerMessage` at the send boundary. Local disk failure becomes a
durable `delivery_failed` outcome; it does not crash the Worker or pretend
delivery. Ack compaction runs only after manager durability plus an audit
retention window.

### P1-2: Storage Correctness and Retention

Introduce a required persistent-root registry: owner, canonical/mirror class,
schema version, retention category, deletion handler, and parity checker. CI
rejects any new data root without an entry. The AgentDag event store adopts the
conversation store transaction discipline: relational write, JSON mirror,
cursor, and index commit/recover together. Rollback verifies the current parity
digest before promoting a mirror; mismatch quarantines the domain.

Canonical audit/session/DAG facts are retained. Rebuildable indexes,
acknowledged spool payloads, temporary previews, and diagnostics receive
bounded policy. Session deletion uses one registered cross-store tombstone
workflow then asynchronous compaction, not hand-picked directory deletion.

### P1-3: Authority and Taxonomy Convergence

Extract one pure `workflowAuthorityKey(record)` and remove local variants.
Every create, rerun, AgentDag execution, heartbeat, terminal transition, and
recovery receives the same persisted fence. A missing claim fails closed.

Define one product `ExecutionKind = direct | delegated | workflow`; route,
runtime, and legacy terms map at adapters. Do not add another enum. Keep a
versioned telemetry-backed mapping until all consumers migrate.

### P1-4: Operations and CI

Export OpenTelemetry traces/metrics for latency, provider continuation errors,
replay count, queue depth, event/evidence gaps, fence rejection, egress denial,
checkpoint age, and parity state. IDs are hashed/redacted. Alerts derive from
explicit SLOs, not Studio JSON files.

Enable Node coverage for changed critical modules first, print failed test file
names and preserve artifacts. Add Windows/Linux protocol and Desktop bootstrap
coverage. Do not gate release on a cosmetic repository-wide percentage.

## P2

### P2-1: Compatibility Removal

Every legacy reader requires inventory, owner, telemetry, removal version,
historical-read policy, and a zero-read observation window. Narrow batches:
block new writes, preserve read translation, observe, backup/export, remove
writer/fallback, then remove reader only after historical migration evidence.
A feature flag alone is not retirement evidence.

### P2-2: Capability Boundary

`SubagentProvider` is the sole lifecycle seam: `spawn`, `followup`,
`interrupt`, `list`, `capabilities`. Its adapter projects canonical
AgentDag/Task/Run facts and owns no parallel state. Enforce
`permission_scopes` at invocation, deny in-process plugins by default, and
negotiate provider/version before loading a descriptor. Unsupported capability
must be explicit in Studio.

### P2-3: Module and Generated Contract Migration

Extract one route domain at a time into modules depending on typed services,
not Express globals. First: provider repair, checkpoint operations, Worker
protocol. Preserve URL, payload, error, and OpenAPI snapshot per extraction.
Studio/Mobile consume generated DTOs and project backend lifecycle facts; old
frontend fallbacks disappear only after dual-read parity and real-session
observation.

### P2-4: Product Completion

Ship a small curated set of published templates and surface import/export/
derive in Studio. Exports remain portable and strip workspace, binding, and
secret material. UI creates drafts; server-side publishing and authorization
remain authoritative.

## Delivery and Rollback

| Batch | Scope | Default | Gate | Rollback |
| --- | --- | --- | --- | --- |
| A | P0 protocol types, fake Worker, fixtures | Off | deterministic equivalence | stop flag use; records remain readable |
| B | P0 delta and provider verification | agent allowlist | streaming/continuation tests | deny new Worker/binding admission |
| C | P0 resume provenance and tool RPC | read-only tool allowlist | crash at each protocol boundary | explicit new in-process attempt only |
| D | P0 egress/auth/secret admission | staging then production | denied-network/bootstrap tests | audited unrestricted only; never disable auth |
| E | P0 release gate | required | E2E/schema/replay | block release |
| F | P1 storage/spool/metrics | shadow parity | fault injection/parity/retention | retain canonical source; quarantine mirror |
| G | P2 debt/product slices | one domain | dual-read/zero-read/UI E2E | restore read-only adapter |

Do not combine protocol version, storage cutover, and routing-default changes
in one batch. This keeps failures attributable and rollback from reinterpreting
durable history.

## Implementation Readiness and Landing Runbook

This section is the executable plan for the current repository snapshot. It is
deliberately stricter than a checklist: an item is not `Done` because a type,
unit test, or feature flag exists. It is `Done` only when the runtime path,
durable records, recovery behavior, and release evidence all satisfy the gate.

### Baseline Truth Table

| Item | Current evidence | Readiness | Release blocker | Next implementation slice |
| --- | --- | --- | --- | --- |
| P0-1 Worker conversation boundary | `runtime-worker-conversation-turn.ts` bridges Worker evidence and handoff; dispatcher contract and explicit boundary guard exist | **Partial** | No versioned `ConversationTurnJob`; no Control Plane tool RPC, checkpoint lifecycle, Desktop RPC, or `onStarted`; Worker advertises `checkpoint: false` | Add protocol v1 job/messages, durable event ack, CP tool RPC, checkpoint writes, and fake-Worker equivalence before enabling any production DAG node |
| P0-2 Delta/activity projection | Codex delta/reasoning emission and Worker bridge tests exist | **Partial** | In-process and Worker paths are not yet one durable projector; completion/delta identity and replay metadata are not universal | Make `(turn_id, provider_item_id, content_kind, sequence)` the unique event key and project SSE/Activity only after commit |
| P0-3 Provider acceptance | Exact connection/model verification and two-stage probe are present | **Conditional** | Live provider continuation matrix and invalidation coverage must be release evidence, not operator observation | Add deterministic fault fixtures plus per-provider-family canary; invalidate on any binding/probe fingerprint change |
| P0-4 Async resume | `202` background resume, request-id idempotency, read reuse, synthetic DeepSeek history, and provenance fields are present | **Partial** | Full operation-resource query/retry semantics and write-effect receipts need end-to-end proof | Finish operation state machine and crash tests around lease acquisition, provider call, and terminal projection |
| P0-5 Security admission | Node fetch guard and fail-closed mode checks exist | **Partial** | `allowlist` must be enforced by an authenticated proxy/Docker network; a label or env var is not enforcement | Ship `none`/`proxy_allowlist`/audited `unrestricted`; reject proxy outage and private/reserved/rebinding destinations |
| P0-6 Release contract | Type checks, OpenAPI inventory, package suites, and smoke scripts exist | **Partial** | No shared harness-contract fixture suite and no complete crash/replay release gate | Add one protocol fixture package consumed by CP, Worker, Gateway, Studio; make it mandatory in CI |
| P1-1 Spool/recovery | Durable spool, ack, reconnect, and process-restart smoke exist | **Partial** | Evidence gap detection, job partitioning, sequence-first replay, bounded gap expiry, and capacity failure handling remain | Make channels independently cursor-checked and quarantine expired gaps without crashing the Worker |
| P1-2 Storage/retention | Relational migration/parity primitives and a root registry exist | **Partial** | Every persistent root is not yet registered and all event stores do not share one transaction boundary | Register roots first; then dual-write, parity-check, cut over, and only then compact/delete |
| P1-3 Authority/taxonomy | Authority stores and several lifecycle fences exist | **Partial** | Duplicate key derivations and rerun paths that bypass the claim remain | Route every create/rerun/recovery/write through one persisted claim and one `ExecutionKind` adapter |
| P1-4 Operations/CI | Metrics modules and package checks exist | **Partial** | Missing SLO-backed alerts, cross-platform protocol coverage, and reliable failure-file reporting | Add deterministic metrics assertions and CI matrix before changing defaults |
| P2-1 Compatibility retirement | Telemetry taxonomy and some legacy flags exist | **Designed** | No zero-read windows or removal evidence | Freeze new legacy writes, observe, export/backfill, then remove readers in separate releases |
| P2-2 Capability boundary | `SubagentProvider` direction and dispatcher capabilities exist | **Designed** | Permission scopes and provider/version negotiation are not enforced at every invocation | Make unsupported capability visible and fail closed before descriptor loading |
| P2-3 Typed/module migration | Generated types and route modules are expanding | **Designed** | Legacy frontend fallbacks and monolithic route ownership remain | Extract one route domain at a time with URL/payload/OpenAPI snapshots |
| P2-4 Product completion | Template APIs and workflow UI foundations exist | **Designed** | No curated published templates or complete import/export/derive UI flow | Ship portable templates without workspace, binding, or secret material |

The truth table is the source of release status. It supersedes optimistic
comments in older roadmap documents and prevents a passing unit test from being
mistaken for an end-to-end capability.

### Landing Order and Change Boundaries

Each batch has one reversible purpose. A batch may add additive schema and
readers, but it must not simultaneously change protocol version, storage
authority, and routing defaults.

#### Batch 0: Freeze and establish the oracle

1. Keep the current in-process path as the compatibility default.
2. Keep Worker DAG routing behind an explicit workspace/agent allowlist; never
   silently fall back when the Worker boundary is requested.
3. Add deterministic provider fixtures that can emit split Unicode/code fences,
   duplicate completion, HTTP 400 continuation failure, delayed first byte,
   disconnect at every Worker message, and malformed sequence numbers.
4. Record baseline counts for terminal sessions, resumable checkpoints,
   duplicate side effects, evidence gaps, provider continuation failures, and
   egress denials.

Exit gate: all existing package suites pass, the deterministic fixture is
green on the old in-process route, and the baseline artifact is stored. If the
gate fails, no protocol or routing default changes are allowed.

#### Batch 1: Protocol v1 and fake Worker equivalence

Add `ConversationTurnJob` and the seven versioned Worker message kinds from
P0-1 to `packages/shared-types`. Validate them at both WebSocket boundaries.
The job contains binding, tool-manifest, checkpoint, lease, and deadline
snapshots, but no long-lived provider secret or authority to write CP records.

The fake Worker must execute the same message sequence as a real Worker and
produce the same normalized `ConversationStreamTurnResult` and Activity
projection. It must be possible to replay a captured fixture without a live
provider.

Exit gate: schema round-trip, version negotiation, unknown-message rejection,
duplicate folding, stale-fence rejection, and disconnect/reconnect tests pass.
Default remains off.

#### Batch 2: Durable turn projector

Create one projector used by in-process and Worker turns. The write order is:

```text
provider/worker message -> validate identity and cursor
                         -> append durable conversation/evidence event
                         -> update checkpoint and Activity projection
                         -> acknowledge Worker message
                         -> publish SSE/UI notification
```

SSE is therefore a delivery optimization, never the source of truth. A
reconnect starts from the last committed cursor. A completed item appends only
text not already represented by deltas. Reasoning is stored under the existing
visibility policy and never replaces final assistant text.

Exit gate: reconnect, duplicate completion, Unicode/code-fence split, partial
output followed by provider error, and historical completed-only sessions all
produce one monotonic conversation.

#### Batch 3: Provider binding and continuation

Persist verification against the normalized tuple defined in P0-3. The probe
must execute an actual harmless tool call and continuation. Store the probe
version and schema fingerprint. Any endpoint, protocol, credential reference,
model, tool schema, or probe-version change invalidates the tuple atomically.

`Repair all` is a durable operation: create one operation id, snapshot the
target agents, process each item idempotently, and return itemized outcomes.
Provider repair events are visible in Activity. Existing attempts retain their
binding snapshot; no automatic model substitution is permitted.

Exit gate: every supported provider family passes success, HTTP 400, timeout,
malformed tool result, and retry/idempotency fixtures. A reachable connection
without continuation proof is not `verified`.

#### Batch 4: Resume as an operation resource

Resume handling must persist the request id and acquire the turn lease before
returning `202`. The operation has monotonic states:
`accepted -> running -> completed | failed | waiting_human`.
Repeated request ids return the same operation and never create a second turn.

Checkpoint continuation records include source checkpoint, native versus
synthetic replay, reused action ids, provider message-format version, and the
receipt for every external write. Pure reads may be reused; unknown or
non-idempotent effects stop at a human gate.

Exit gate: double resume, gateway timeout, delayed provider response, process
restart, stale lease, and provider HTTP 400 all leave one resumable, auditable
outcome with no duplicated side effect.

#### Batch 5: Real Worker tools and security admission

Implement the CP-owned tool RPC before enabling write-capable Worker nodes.
Every request checks the immutable manifest, workspace/Desktop authorization,
action idempotency key, and execution fence. The Worker receives a durable
receipt, not permission to retry an unknown write.

Use explicit egress modes:

| Mode | Worker network | Required behavior |
| --- | --- | --- |
| `none` | Docker `--network none` | No network calls; admission succeeds only when this isolation is active |
| `proxy_allowlist` | Authenticated egress proxy only | Proxy resolves and filters host/IP at connect time; private/reserved/rebinding targets denied |
| `unrestricted` | Dedicated audited network | Production acknowledgement and audit reason required |

A missing proxy, internal auth secret, or required master key is an admission
failure. It must never downgrade to bridge networking or development identity.

Exit gate: private URL, DNS rebinding, proxy outage, missing auth, denied tool,
stale fence, Worker kill before/after receipt, and duplicate RPC tests pass.

#### Batch 6: Spool, restart, and storage parity

Partition spool by `worker_id/job_id`; order each event/evidence channel by
sequence, not wall-clock time. Keep separate cursors, reject gaps, and assign a
bounded replay deadline. An expired gap is quarantined with an operator action;
it does not permanently block unrelated jobs or crash the Worker.

Register every durable root with owner, canonical/mirror class, schema version,
retention category, deletion handler, and parity checker. Event append, JSON
mirror, cursor, and index commit in one transaction or enter quarantine. A
rollback verifies parity before changing the authority phase.

Exit gate: crash at each write boundary, mirror mismatch, failed disk write,
spool capacity, process restart, retention dry-run/apply, and rollback parity
tests pass. Docker recovery is required for release; if Docker is unavailable,
the result is `environment blocked`, not `passed`.

#### Batch 7: Release gate and staged enablement

Add the shared `harness-contract` suite to CI and run it with Control Plane,
Worker, Gateway, and Studio. Required CI layers are:

1. Type/schema/OpenAPI checks and focused unit tests.
2. Deterministic provider and fake-Worker contract tests.
3. Worker crash/replay and process-restart integration tests.
4. Browser E2E for Activity, waterfall deltas, DAG topology, checkpoint
   resume, and child-conversation inspection.
5. Docker egress and recovery smoke tests on a runner with the Docker engine.

Enable in this order: read-only Worker DAG allowlist, streaming-only turns,
read-only tool RPC, scoped workspace writes, then broader provider/agent
coverage. Each step requires a canary window with no increase in duplicate
effects, terminal-state violations, event gaps, or unhandled lifecycle errors.

### Regression Controls

The following controls are mandatory for every batch:

- **No silent fallback.** A requested Worker boundary or unsupported capability
  fails before child-turn creation. An audited operator action may start a new
  attempt in another boundary; the old attempt remains immutable.
- **Additive persistence first.** Add columns/records and dual-read before
  changing authority. Backfill is resumable and idempotent. Do not delete old
  records until the observation window is complete.
- **Monotonic lifecycle.** All session, workflow, node, turn, checkpoint, and
  operation writes use one transition guard. Terminal states cannot be
  overwritten by late evidence or recovery projections.
- **Identity and fence on every message.** Validate workspace, job, turn,
  attempt, worker, sequence, and authority token before persistence.
- **Idempotency at every side-effect boundary.** Request, turn, action, event,
  receipt, and repair-operation keys are durable and replay-safe.
- **Projection isolation.** Studio reads canonical projections and cursors; UI
  notifications can be dropped and rebuilt. No UI timer or stale response may
  close a live stream.
- **Feature flags are kill switches, not completion evidence.** Every flag has
  owner, default, rollout scope, telemetry, expiry, and rollback procedure.
- **Release evidence is classified.** Report `passed`, `failed`, `skipped`, and
  `environment blocked` separately. A missing Docker engine or live provider
  credential cannot be reported as a passing recovery test.

### Go/No-Go Checklist

Before changing a default or publishing a Worker-enabled release, the release
owner must attach:

- protocol/schema and OpenAPI diffs with backward-compatibility results;
- deterministic provider matrix and fake-Worker equivalence output;
- crash/reconnect/replay evidence for every terminal and tool boundary;
- storage-root registry and parity/retention report;
- security admission report, including private-address rejection;
- canary metrics for duplicate effects, gaps, fence rejects, checkpoint age,
  provider continuation errors, and egress denies;
- explicit list of tests passed, skipped, and environment-blocked;
- rollback command/flag and confirmation that old durable records remain
  readable.

Any missing artifact is a no-go. The release can remain on the previous
in-process or read-only allowlist default while the artifact is produced.

## Mandatory Test Matrix

| Scenario | P0 | P1 | P2 |
| --- | --- | --- | --- |
| direct completed-only provider turn | required | regression | regression |
| live delta, reconnect, duplicate completion | required | required | regression |
| tool continuation and provider HTTP 400 | required | regression | regression |
| double resume, gateway timeout, delayed provider | required | required | regression |
| Worker kill around event and tool receipt | required | required | regression |
| parallel/pipeline/review/gate DAG | required | regression | regression |
| stale authority, cancel, process restart | required | required | regression |
| private URL, proxy outage, missing auth key | required | regression | regression |
| mirror crash, parity failure, retention/delete | regression | required | regression |
| legacy read observation window | regression | regression | required |
| Studio waterfall, Activity, drawer, templates | required | regression | required |

The scripted provider can delay, disconnect, duplicate, reject continuation,
or emit malformed events. It is the deterministic release oracle; live tests
only validate provider integration.

## Completion

P0 is complete only when a real provider runs an opted-in DAG node through the
Worker protocol, emits live deltas, completes a tool continuation, and survives
the injected failures without duplicate side effects, with browser E2E green.

P1 is complete only when every durable root has policy/parity coverage, spool
gaps cannot lock a Worker forever, every authority write is fenced durably, and
production telemetry exposes these facts.

P2 is complete only after compatibility observation windows, generated contract
adoption, permission enforcement, and product E2E are green. A design document
or unit-test-only result never marks an item Done.
