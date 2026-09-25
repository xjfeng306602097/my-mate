# DAG multiprocess budget acceptance

Date: 2026-09-16. Scope: the relational-primary DAG budget reservation seam
between durable `AgentRun` creation and the later DAG `budget_usage`
projection. The fixture uses only a dedicated test SQLite root and an invalid
provider URL; it does not read, change, or call user Provider data.

## Reproduction and fix

The independently spawned child in
`test/fixtures/agent-dag-budget-gap-worker.ts` performs the production calls
in this order:

1. `reserveAgentDagBudget`
2. `createAgentRun`
3. signals its parent and waits to be killed before the DAG budget projection

The parent kills that child with `SIGKILL`, waits beyond the reservation TTL,
then starts a replacement child that calls `reclaimExpiredAgentDagBudgetReservations`
and attempts an additional one-run admission. The test root is created below:

```text
C:\project\my-mate\tmp\review-current\dag-multiprocess-0916
```

Before the fix, the real reproduction produced:

```json
{"phase":"replacement_admission","reclaimed":1,"replacement_admitted":true}
```

The relational row's `metadata_json` was a complete public `AgentRun` record,
with runtime values under `metadata.execution_generation` and
`metadata.usage_summary`. The budget recovery code incorrectly read the root
of that envelope, so it failed to recognize the durable run and reclaimed the
reservation after TTL.

`agent-dag-budget-store.ts` now obtains runtime values through one
envelope-aware reader. It uses `metadata` for normal relational-primary rows
and retains a flat fallback only for old SQL fixture/backfill compatibility.
The reader is used by durable-run detection and generation-specific recovery
receipt reconciliation.

## Post-fix independent-process evidence

Command:

```powershell
node --experimental-sqlite --loader ./tmp/review-current/snapshot-dag-loader.mjs ./tmp/review-current/dag-multiprocess-0916/acceptance.ts
```

The completed run recorded its durable evidence in:

```text
tmp/review-current/dag-multiprocess-0916/run-2026-09-16T03-16-57-904Z-8/evidence.json
```

Result:

```json
{
  "relational_primary": "relational_primary",
  "crash_boundary": {
    "child_signal": "SIGKILL",
    "recovery": { "reclaimed": 0, "replacement_admitted": false },
    "reservation": { "status": "reserved", "dispatched_at": null },
    "durable_agent_runs": 1,
    "budget_agent_runs": 0
  },
  "lease_race": {
    "claims": [{ "owner": "race-worker:49404", "token": 2 }, null],
    "stale_fence_rejected": true
  }
}
```

This shows that a durable local AgentRun keeps one-run capacity reserved even
after TTL when the budget projection is still zero. The replacement has an
explainable constrained state instead of silently replaying the node. The
same driver also starts two independent lease contenders after expiration:
exactly one acquires a newer token, and a `saveAgentDag` using the expired
fencing token is rejected.

## Regression coverage

`test/agent-dag-budget-relational-primary-envelope.test.ts` configures an
isolated relational-primary store, creates a real run with `createAgentRun`,
and asserts the production envelope contains `metadata.execution_generation`.
It then verifies that a post-TTL replacement admission remains rejected while
the DAG has not projected its budget usage.

Validated commands:

```powershell
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/agent-dag-budget-store.test.ts
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/agent-dag-budget-relational-primary-envelope.test.ts
```

Results: budget-store tests `10/10` pass; real-envelope relational-primary
test `1/1` pass. The test runner needs normal local process-spawn permission
on Windows; restricted sandbox execution fails before test code with
`spawn EPERM`.

## Boundary and remaining production acceptance

This fixture proves the exact killed storage seam, one-time budget admission,
and lease generation fencing. It intentionally does **not** call a real
Provider. A local AgentRun proves that replay is unsafe, but it does not prove
whether a Provider received a request. The current safe outcome is to retain
the reservation until a fenced recovery path can reconcile a durable execution
receipt or an operator resolves it.

`test/agent-dag-restart-process.test.ts` remains the separate full-runner
restart suite for partial parallel join recovery. Production closure still
requires a multi-process restart test with persistent Provider execution
receipts/checkpoints, proving that a retry neither duplicates a Provider call
nor leaves the user without a recoverable action.

The relational-primary case was re-run after this change:

```powershell
node --experimental-sqlite --import tsx --test --test-concurrency=1 --test-name-pattern relational_primary test/agent-dag-restart-process.test.ts
```

Result: `1/1` passed in 24.1 seconds. It confirms runner-level recovery of a
partial parallel join, but does not change the Provider-receipt limitation
above.
