# Memory architecture comparison: Hermes, QM, DeepSeek Harness, and My Mate

Date: 2026-08-14

## Scope and source baselines

This is a source-level review, not a comparison of product claims.

- Hermes Agent: `NousResearch/hermes-agent` remote HEAD `423f92e607dd51908d23b04758bc0fcd6ec5ff39`, checked on 2026-08-14.
- QM: `yc-software/qm` remote HEAD `d752485d44c26724e6c4e05a7a9acb6331db3455`, checked on 2026-08-14. The earlier local review used `866764ed6ea34acc2d444d2e38e98cb7f7a9070f`; Memory-related changes between the two commits are called out below.
- DeepSeek Harness: local source at `C:\Users\shaw3\Downloads\deepseek-harness-master`.
- My Mate: current workspace source and local runtime records.

These systems use the word Memory for different things. A fair comparison must separate three layers:

1. Session truth: the durable event/transcript history used to replay and recover work.
2. Working context: the bounded projection sent to the model for the current turn.
3. Long-term memory: selected facts, preferences, conclusions, or resources recalled across sessions.

## Executive verdict

No project is the complete winner.

- DeepSeek Harness is strongest at session truth, replay, compaction transactions, and recovery semantics. It is not a complete first-party long-term personal-memory system.
- QM is strongest at a small, legible, scope-aware notebook that users can directly edit and restore. Its retrieval and fact-level governance remain weak.
- Hermes is strongest at practical integration and provider extensibility. Its built-in file memory is deliberately small and cache-stable, while richer semantics are delegated to one selected external provider. Governance therefore varies by provider.
- My Mate has the richest first-party governance model, but the weakest operational activation loop in the observed runtime: it has many components, yet very little durable memory is committed or recalled.

The right direction for My Mate is not to replace its design with one of these systems. It should retain its canonical/candidate/provenance/sensitivity/retention model, while borrowing DeepSeek's immutable session ledger, QM's readable current view and disciplined capture, and Hermes's provider lifecycle and prompt-cache discipline.

## Architecture comparison

| Dimension | DeepSeek Harness | QM | Hermes Agent | My Mate |
| --- | --- | --- | --- | --- |
| Primary abstraction | Append-only session events and derived Surface | One Markdown notebook per scope | Built-in `MEMORY.md`/`USER.md` plus one external provider | Canonical memories, candidates, contexts, snapshots, overlays, feedback |
| Session truth | Strongest: append-only `SessionEvent` log | Durable sessions exist, but notebook is separate | Session database plus provider hooks | Session messages, checkpoints, DAG/run records |
| Context compaction | Transactional start/replacement/end events; originals remain | Not the core Memory mechanism | Context compression with pre-compress provider hook | Context ledger and snapshots exist, but activation is fragmented |
| Automatic capture | External Memory MCP, not core Harness | Default per-turn extraction, buffered and async | Provider-dependent; built-in is model-curated via tool/nudges/flush | Deterministic extraction by default plus background review |
| Source discipline | Session references are explicitly untrusted/read-only | Prompt accepts only the user's own claims; second-hand claims excluded | Built-in threat scan; provider behavior varies | Structured source, message/action/provider links |
| Retrieval | Session projection/reference; external MCP for long-term retrieval | AND substring matching over bullets | Built-in snapshot; external providers offer semantic/profile/context search | Hybrid lexical/ngram; optional embeddings |
| Scopes and authorization | Session/reference boundaries | `personal/channel/team/org/group` plus signed read/write capabilities | Profile/user/session parameters; provider-specific isolation | User/workspace/project/agent scope plus policy |
| Version and concurrency | Append-only event order | PG revisions/history/restore and CAS; current file backend now serializes per scope and uses CAS where supported | Atomic file writes and drift refusal; provider-specific remote behavior | Versioned canonical records and candidate resolution |
| Human review | Not a first-party long-term-memory review queue | Direct edit/delete/restore; automatic capture/consolidation does not require per-fact approval | Write gate can allow, block, or stage built-in writes; external provider behavior varies | First-party candidate review and policy decisions |
| Deletion and retention | Original session events retained; external provider policy varies | Scratch log 14 days; main notebook has no TTL; PG old revisions remain | Bounded built-in files; explicit remove; external provider policy varies | Retention, purge, backup, sensitivity and encryption |
| Audit quality | Best for session transformations | Action/scope audit and PG revision history, but no immutable fact provenance | Good operational guards, but no uniform provider-level audit contract | Best schema ambition; runtime outcomes are often silent and hard to understand |
| Prompt/cache behavior | Surface controls context size | Recall injected each turn | Frozen built-in snapshot per session; writes do not mutate system prefix | Recall is dynamic; effectiveness currently low |
| Failure behavior | Durable session log supports recovery | Background capture generally does not block the turn | Provider prefetch timeout, async serialized sync, bounded shutdown drain | Extensive fail-open paths can turn failures into invisible non-use |

## DeepSeek Harness

DeepSeek Harness treats the append-only session event stream as the source of truth. The model-facing Surface is a projection, not the authoritative record. Compaction is represented as an auditable transaction: `compaction/start`, a summary or replacement, then `compaction/end`. Original events are not silently rewritten or deleted.

The default compaction policy starts around 80% context use and preserves roughly 16% of the newest material. Session references provide explicit cross-session access and are marked untrusted/read-only, which prevents an old transcript from silently becoming higher-authority instructions.

This makes DeepSeek the strongest design for long tasks, crash recovery, and explaining exactly why the current context differs from the original transcript. However, its first-party responsibility ends there. Durable user facts, semantic recall, conflict resolution, TTL, and deletion are delegated to external MCP systems such as Memorix or Engram. The Harness can audit a Memory tool call, but it cannot guarantee the external service's provenance, retention, or conflict semantics.

What My Mate should borrow:

- An immutable event ledger as the source of truth for every Memory extraction, recall, promotion, rejection, and compaction.
- Transactional compaction events rather than an opaque summary overwrite.
- Explicit trust labels on imported session/reference content.
- A derived Surface that can always be reconstructed from durable events.

## QM (`yc-software/qm`)

QM models Memory as a readable notebook per scope. The service exposes `recall`, `capture`, `query`, `read`, and `replace`, with optional revision/history/restore support. Its scopes are `personal`, `channel`, `team`, `org`, and `group`; signed capability claims limit which scopes an Agent may read or write.

The default `per-turn` strategy asynchronously extracts facts after a successful turn. Its prompt is unusually disciplined: only the speaking user's own preferences, instructions, and durable facts are eligible; assistant inferences, second-hand claims, credentials, secrets, and one-off details are excluded. That policy is still prompt-based rather than a deterministic validator.

The notebook is intentionally simple. It normalizes and deduplicates bullets, caps them at 300, and silently drops the oldest bullets on overflow. Query is lexical AND-substring matching, not semantic retrieval. Consolidation asks a model to emit `UPDATE`, `DELETE`, and `ADD` actions after roughly ten new bullets. The prompt says not to delete facts the user explicitly asked it to remember, but the final decision is still an automatic model rewrite.

The Postgres backend is the robust implementation: append-only revisions, scoped advisory locking, optimistic concurrency, history, and restore-as-new-revision. The file backend has no history/restore. At current remote HEAD `d752485`, QM improved the file path with a per-scope queue and added compare-and-set protection to consolidation and scratch promotion. This fixes important lost-update races found in the older `866764e` snapshot, but it does not change the remaining governance limitations.

QM's main notebook has no TTL or purge contract. Scratch logs are retained for 14 days, while clearing a Postgres notebook creates an empty new revision and leaves old revisions present. Auditing records operations and scopes, not fact-level source evidence, extraction inputs, model identity, confidence, or old/new diffs.

What My Mate should borrow:

- The simple, directly readable "Current memory" notebook view.
- First-person-only extraction rules and burst/quiet-window aggregation.
- Scope capabilities that are easy to reason about.
- CAS, serialized writes, history, and restore-as-new-revision.

What it should not copy:

- Silent oldest-first eviction at 300 bullets.
- Automatic model deletion without a risk-aware review boundary.
- Plain substring retrieval as the only search path.
- Indefinite retention of the main notebook and historical revisions.

## Hermes Agent

Hermes now has two complementary Memory layers.

The built-in layer is always local and deliberately bounded: `MEMORY.md` stores Agent notes and `USER.md` stores the user profile. At session start both files are scanned and injected as a frozen system-prompt snapshot. Mid-session writes are durable immediately but do not mutate the prompt snapshot, preserving a stable provider cache prefix. Default limits are about 2,200 and 1,375 characters respectively.

The built-in write path is more defensive than its small format suggests. It uses atomic replacement, refuses replace/remove operations when external drift would cause loss, backs up drifted content, rejects unreadable-file overwrites, scans entries for prompt-injection/exfiltration patterns, and can allow, block, or stage writes through a write-approval gate. The Agent is nudged periodically and may receive a final flush turn before compression/reset/exit, so capture is model-curated rather than an unconditional per-turn extractor.

The second layer is a `MemoryProvider` interface with lifecycle hooks for initialize, static prompt text, prefetch, queued prefetch, turn sync, session end/switch, pre-compression extraction, built-in-write mirroring, delegation, shutdown, and backup paths. Hermes ships several provider plugins, including Mem0, Honcho, Hindsight, Supermemory, ByteRover, OpenViking, Holographic, and RetainDB. Only one external provider may be active at a time, avoiding conflicting stores and uncontrolled tool-schema growth.

Operational behavior is carefully isolated from the foreground turn:

- External prefetch is bounded to eight seconds and a still-running prefetch is skipped on the next turn.
- Turn synchronization and queued prefetch use one background worker, preserving write order.
- Shutdown gives queued work a bounded five-second drain and records abandoned work counts.
- Trivial prompts and expanded skill scaffolding are excluded from recall/capture inputs.
- Cron, subagent, and flush contexts normally skip external Memory so machine-authored activity does not pollute the user model.

Hermes's strength is the lifecycle and ecosystem, not a single uniform fact model. Mem0 may provide semantic extraction and deletion; RetainDB may provide profiles, dialectic synthesis, files, and a durable queue; other providers expose different semantics. The common interface does not require fact-level provenance, candidate review, TTL, sensitivity classes, or a universal audit trail. Selecting a provider therefore changes governance guarantees, not just storage.

What My Mate should borrow:

- A formal provider lifecycle with explicit prefetch, sync, session-boundary, pre-compaction, and shutdown contracts.
- One active external semantic provider at a time.
- Stable session-level prompt snapshots and explicit cache invalidation boundaries.
- Background serialized writes, bounded waits, circuit breakers, and visible abandoned-write telemetry.
- Skipping autonomous/subagent capture unless provenance and ownership are explicit.

What it should not copy:

- Treating all provider implementations as governance-equivalent.
- Depending on tiny injected files as the sole memory substrate for a collaborative product.
- Mirroring writes to an external provider without a durable cross-store reconciliation record.

## My Mate: current gap

My Mate already has more first-party governance primitives than the three references: canonical records, candidates and review, source/confidence/importance/sensitivity fields, scoped recall, hybrid retrieval, encryption, retention, backup/purge, turn-context ledgers, snapshots, overlays, feedback, and Memory Center UI.

The problem is not missing architecture. It is failure to turn conversations into useful, visible Memory.

The observed local runtime showed:

- 1 canonical memory.
- 22 pending candidates.
- 1,545 background reviews.
- 1,527 `no_durable_memory_detected` outcomes.
- 0 background commits.
- 1,722 automatic recall queries and 38 hits, about 2.2%.
- 0 embedding hits.
- 0 model extraction attempts.
- 937 turn contexts, but only 9 automatic-recall entries.

Defaults explain much of this behavior: deterministic extraction is active, embeddings are disabled, writes require review, and automatic recall is enabled. The system repeatedly executes review and retrieval machinery over an almost-empty canonical store. Many failures are fail-open and become telemetry rather than a clear user-visible state.

This creates an inversion: My Mate has the strongest governance schema but the weakest proof that Memory improves an actual conversation.

## Recommended target design

Use a two-plane model.

### Evidence plane

An append-only ledger records all Memory-relevant events:

- source observation accepted for extraction;
- candidate proposed, with exact source message/action and extractor version;
- candidate approved, rejected, superseded, expired, or purged;
- canonical fact recalled, including query, rank evidence, and turn;
- compaction started/completed and the event range it replaced;
- external provider write/read/delete plus reconciliation status.

This plane follows DeepSeek's event-source principle. It is immutable apart from governed retention/purge and is not directly injected into the model.

### Serving plane

A bounded, user-readable current view is materialized from approved canonical records. It should resemble QM's notebook in the UI, but retain My Mate's record IDs, scope, source, sensitivity, expiry, and version beneath each item. The model receives a stable core snapshot plus a small query-specific overlay.

This plane follows QM's legibility and Hermes's cache-stable snapshot discipline. It may be rebuilt from the evidence plane.

## Implementation order

### Phase 0: establish truthful metrics

- Publish a Memory funnel per workspace: eligible turns -> extraction attempts -> proposed facts -> reviewed -> committed -> recalled -> positively used.
- Replace `no_durable_memory_detected` as an opaque terminal reason with explicit categories: no eligible user claim, extractor unavailable, extractor returned none, policy rejected, duplicate, low confidence, sensitive, or failure.
- Show pending/failed background work in Memory Center instead of only logging it.

Acceptance: every successful conversation turn has an explainable Memory outcome without reading server logs.

### Phase 1: make capture produce signal

- Keep review mode, but run a real model extractor for eligible first-person user claims.
- Adopt QM's exclusions for assistant inference, second-hand claims, secrets, and ephemeral details as deterministic post-validation where possible.
- Aggregate short turn bursts before extraction to reduce noise and cost.
- Never extract autonomous, reviewer, planner, or delegated output as user facts unless it is explicitly typed as Agent/project memory with provenance.

Acceptance: a fixed multilingual corpus produces expected candidates with measured precision/recall; background reviews no longer overwhelmingly terminate as unexplained no-op.

### Phase 2: make recall useful and cheap

- Enable and validate one embedding provider, retaining lexical/ngram fallback.
- Separate stable core snapshot from dynamic recall overlay.
- Skip recall for trivial acknowledgements and turns with no semantic signal.
- Persist recall evidence and user feedback against the exact memory version.

Acceptance: benchmarked recall hit rate and precision improve materially without making simple-turn latency worse.

### Phase 3: make history and compaction auditable

- Add immutable Memory lifecycle events and transactional compaction records.
- Preserve the original source range and make every serving snapshot reproducible.
- Restore creates a new version/event; it never rewrites history.

Acceptance: an operator can reconstruct why a fact existed, changed, was recalled, and disappeared.

### Phase 4: formalize external providers

- Add a Hermes-like provider interface, but require capability declarations for search, write, delete, export, provenance, retention, and health.
- Permit one active semantic provider per scope/tenant until reconciliation semantics are proven.
- Keep My Mate canonical memory authoritative; external stores are indexed replicas or candidate sources, not silent alternate truth.
- Queue writes durably, bound prefetch latency, use circuit breakers, and expose lag/failure/reconciliation status.

Acceptance: disabling or losing an external provider does not lose canonical facts or block a foreground conversation.

## Product decision

My Mate should remain review-first by default, but review-first must not mean invisible and inert. The UI should offer:

- Current memory: concise, editable, grouped by scope, with source and expiry available on demand.
- Pending suggestions: batch review with the source quote visible.
- Activity/history: version timeline, recall usage, restore, and purge.
- Health: extraction, embedding, external provider, queue lag, and failure state.

Automatic mode should be allowed only for low-risk fact classes and must still create the same immutable evidence events. Sensitive, inferred, destructive, scope-expanding, and conflict-resolving mutations should remain reviewed.

## Final ranking by use case

| Use case | Best reference | Reason |
| --- | --- | --- |
| Long-task recovery and replay | DeepSeek Harness | Immutable session events and transactional compaction |
| Small human-readable team memory | QM | Scoped notebook, direct editing, history, restore |
| External memory ecosystem | Hermes | Mature provider lifecycle and many integrations |
| Prompt-cache stability | Hermes | Frozen session snapshot and explicit reload boundaries |
| First-party governance ambition | My Mate | Candidate review, provenance, sensitivity, retention, purge |
| Current end-to-end usefulness in this workspace | Not My Mate yet | Very low commit and recall activation despite extensive machinery |

The central judgment is therefore: My Mate's direction is not fundamentally wrong, but it has optimized the control plane before proving the memory loop. The next milestone should be a measurable, explainable capture-to-recall loop, built on immutable evidence, rather than another expansion of the schema or UI surface.

## Key source evidence

Hermes Agent at `423f92e`:

- [`agent/memory_provider.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/agent/memory_provider.py)
- [`agent/memory_manager.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/agent/memory_manager.py)
- [`tools/memory_tool.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/tools/memory_tool.py)
- [`agent/agent_init.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/agent/agent_init.py)
- [`plugins/memory/mem0/__init__.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/plugins/memory/mem0/__init__.py)
- [`plugins/memory/retaindb/__init__.py`](https://github.com/NousResearch/hermes-agent/blob/423f92e607dd51908d23b04758bc0fcd6ec5ff39/plugins/memory/retaindb/__init__.py)

QM at `d752485`:

- [`src/memory/memory-service.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/memory/memory-service.ts)
- [`src/memory/postgres-memory-service.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/memory/postgres-memory-service.ts)
- [`src/memory/strategies/per-turn.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/memory/strategies/per-turn.ts)
- [`src/memory/strategies/consolidation.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/memory/strategies/consolidation.ts)
- [`src/memory/strategies/scratch-promote.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/memory/strategies/scratch-promote.ts)
- [`src/auth/capability-token.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/auth/capability-token.ts)
- [`src/api/routes/surface.ts`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/src/api/routes/surface.ts)
- [`SECURITY.md`](https://github.com/yc-software/qm/blob/d752485d44c26724e6c4e05a7a9acb6331db3455/SECURITY.md)

DeepSeek Harness local source:

- `packages/core/session/src/types.ts`
- `packages/compaction/compaction-basic/src/region.ts`
- `packages/compaction/compaction-basic/src/config.ts`
- `packages/context/session-reference/src/index.ts`
- `examples/mcp-memory/README.md`

My Mate current source:

- `services/control-plane/src/memory-background-review.ts`
- `services/control-plane/src/memory-auto-recall.ts`
- `services/control-plane/src/memory-retrieval-index.ts`
- `services/control-plane/src/memory-settings-store.ts`
- `services/control-plane/src/memory-store.ts`
- `services/control-plane/src/memory-operations.ts`
