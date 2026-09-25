# Agent DAG architecture review (2026-09-15)

Scope: proposal → compile → scheduler → runner → result aggregation → terminal, based on current source. Static review; focused tests were started but did not complete within the review window.

## Findings

1. **P1 – automatic reviewer rework keeps stale dependency-result pins.** In `AgentDagRunner.requeueRejectedReviews`, reworked ancestors are queued but downstream `dependency_result_bindings` are not invalidated. `bindDependencyResults` intentionally skips any existing binding, so a revised upstream result is never rebound and the reviewer receives the old `result_id` (runner lines 3303-3380, 1464-1483). Manual retry invalidates these pins in `agent-orchestration-store.ts:1054-1068`, proving the paths diverge. Trigger: reviewer rejects an all-join dependency after upstream revision. Impact: terminal aggregation can certify stale material. **P1.**

2. **P1 – filesystem lease fencing is not atomic across read/delete/claim.** `acquireAgentDagLease` reads an expired lease, removes it, then claims with `openSync("wx")`; `reclaimExpiredAgentDagLease` similarly reads then deletes (`agent-dag-lease-store.ts:150-210, 300-320`). Two processes can both observe expiry and race around deletion/fencing-token persistence, allowing a stale owner to mutate before the newer token is visible. SQLite-primary avoids this path, but file-json remains a supported backend and restart tests exercise it. **P1.**

3. **P2 – budget exhaustion check runs after terminal work and can mask successful completion.** Runner checks `dag.budget_usage.agent_runs >= max_total_agent_runs` immediately after scheduling/cleanup (`agent-dag-runner.ts:2616-2622`), then gives `budgetLimitReason` precedence in final status (`2688-2691`). A DAG whose last required node consumes the final allowed run can become `waiting_human` despite all nodes completed. Trigger: exact run-budget boundary. **P2.**

4. **P2 – terminal event replay is unfenced.** The terminal fast path appends missing `run.completed`/`run.failed`/`run.cancelled` without a lease fence (`agent-dag-runner.ts:2250-2278`). A concurrent recovery/new owner can append a terminal event from an older snapshot after a newer generation has committed, defeating the stated “every durable mutation fenced” rule. **P2.**

## Strengths

Compile path validates state and node contracts, topological dependencies, role/tool/provider pins (`orchestration-protocol.ts:1048-1190`). Runner bounds dependency payloads to 32 KiB while preserving IDs (`agent-dag-runner.ts:1280-1417`), records immutable result bindings, has lease heartbeat/fencing, controlled-loop fuses, parallel scheduling, human gates, and process-restart/recovery tests. Relational primary has transactional lease acquisition; JSON fallback remains weaker.

## Scores (0–10 rubric)

- DAG functionality: **7/10** (broad path coverage; automatic rework inconsistency remains).
- Reliability/recovery: **6/10** (lease and restart machinery with focused tests, but file-json race and unfenced terminal replay).
- Maintainability: **7/10** (clear modules and evidence, duplicated recovery paths).
- Overall: **6.5/10**.

## Minimum fix order

1. Invalidate downstream pins whenever automatic reviewer rework queues an ancestor; add regression test asserting new `result_id` reaches reviewer.
2. Make file-json lease expiry/claim a single atomic primitive (or require SQLite primary in multi-process mode); add two-process race test.
3. Compute terminal success before budget-limit gating, or only apply budget block when non-terminal work remains.
4. Acquire/present current fence before terminal event replay and reject stale snapshots.

Acceptance gaps: no completed evidence for a concurrent lease race, automatic rework pin invalidation, or exact budget-boundary terminal status in this review run.
