# Recovery final audit - 2026-09-17

Scope: focused, source-and-test review of accepted Runtime Worker receipt recovery and the historical DAG state split captured in `tmp/desktop-resilience-20260917/stalled-dag-readonly.json`. The source repair covers recovery reconciliation and the explicit receipt-abandon gate protocol; no renderer code or acceptance-profile database was modified.

## Confirmed

- `workflow:0024` is registered in `services/control-plane/src/db/all-domain-schema-registrations.ts`. It invokes the idempotent reservation installer, which adds `execution_generation` and `dispatch_binding_json` to `relational_agent_dag_budget_reservations` when absent.
- A dispatch binding contains the reservation, AgentRun, child Session, generation, execution boundary, checkpoint, Runtime Worker job/run/node identities, and deterministic provider request key. The accepted-recovery test checks those values after the first dispatch and after replacement-owner completion.
- The owner-loss regression uses the real `AgentDagRunner`, `RuntimeWorkerConversationTurnDispatcher`, relational-primary cutover, SQLite persistence, budget reservation, leases, and workflow authority claim. It explicitly expires the reservation before the second owner starts.
- Lease loss and authority loss both reattach one accepted job, retain the original AgentRun, child Session, and generation, create no second job, issue no cancellation, and commit the original reservation. The focused run passed 2/2.
- Startup recovery now reconciles each node against task/run/checkpoint facts for its current `execution_generation` before altering the runnable frontier. An assigned active AgentRun corrects stale node generation first. Terminal evidence is applied only to an active node, an already-terminal node, or the task that explicitly points at that terminal AgentRun; a queued revision or reviewer rework is never replaced by an old completed attempt. A task terminal state without matching current-generation run/checkpoint evidence becomes a receipt review, not an automatic replay.
- Reattachment requires a strict Runtime Worker receipt: current generation, `runtime-worker` boundary, deterministic reservation identity, matching AgentRun and child Session, and nonempty checkpoint/job/run/node/request identities. The replacement lease also runs the existing budget reconciliation and requires the reservation to be returned as an approved reattach candidate. Only then is the projection queued for the runner's existing reattach path. A malformed, incomplete, non-Worker, identity-mismatched, or metadata-only binding creates a `dispatch_receipt` gate and leaves the DAG `waiting_human`; it is never replayed.
- A pending `dispatch_receipt` gate disables the retry plan and rejects every resolution except `{ approved: true, response: { decision: "abandon" } }`. Consuming that resolution cancels same-generation historical AgentRuns without a reservation receipt, records `node.dispatch_receipt_abandoned`, clears the assignment, and runs the replacement under a new generation.
- New regression `agent-dag-historical-recovery.test.ts` reproduces terminal projection drift, receipt-unknown recovery, explicit abandonment, stale-generation isolation, and the captured queued-revision/queued-reviewer-rework split.

## Validation run

1. `npm --prefix services/control-plane run check`: passed.
2. `node --experimental-sqlite --import tsx --experimental-test-isolation=none --test --test-concurrency=1 test/agent-dag-historical-recovery.test.ts`: passed 4/4 outside the Windows sandbox.
3. `node --experimental-sqlite --import tsx --experimental-test-isolation=none --test --test-concurrency=1 test/agent-dag-historical-recovery.test.ts test/agent-dag-runtime-worker-accepted-recovery.test.ts`: passed 6/6 outside the Windows sandbox. The sandbox blocks tsx/esbuild's local helper with `spawn EPERM`.

## Evidence boundary

The Worker transport in `agent-dag-runtime-worker-accepted-recovery.test.ts` is an in-memory facade. It supplies accepted acknowledgements and later Worker events; it is not a Worker container, a real Provider, or a multi-process container E2E. The package fingerprints prove the reviewed source was packaged, but do not by themselves prove native Desktop or external Provider recovery.

The real UI-confirmed historical run remains a failure record: `resume-failure.json` shows that the existing Proposal was confirmed through UI and then timed out; its read-only DAG capture shows the reviewer rework split. This repair makes that class of durable state fail closed. It does not retroactively complete or mutate the preserved acceptance database.

## Remaining limits

- No actual Worker/Skill container restart or Provider request receipt was exercised here.
- An in-process Provider call with no durable dispatch receipt intentionally remains `waiting_human`; automatic replay is still prohibited.
- User cancellation, explicit retry, and reviewer rework are not recovered as successful work by this path. Their existing run-control/UI actions retain authority to create a new generation after confirmation.
