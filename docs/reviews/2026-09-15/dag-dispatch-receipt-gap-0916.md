# DAG Dispatch Receipt Gap Audit

Date: 2026-09-16. This is a read-only audit; no production source, Provider configuration, or user data changed for this review.

## Finding

The fail-closed reservation fix correctly prevents duplicate work, but an undispatched reservation with a durable local `AgentRun` has no automatic resolution path. `reclaimInDatabase` retains it and startup reconciliation only processes rows where `dispatched_at IS NOT NULL`; the killed seam remains `dispatched_at=NULL` and is deliberately outside that branch.

## Existing Durable Evidence

The Runtime Worker conversation path persists `checkpoint_id`, `job_id`, `run_id`, and `node_run_id` on the child Session before dispatch, plus Worker job state and evidence. Existing tests prove that a completed handoff can recover without a new Worker job and that an accepted Worker job is not redispatched.

```powershell
node --experimental-sqlite --import tsx --test --test-concurrency=1 test/app-agent-turn-boundary.test.ts
node --experimental-sqlite --import tsx --test --test-concurrency=1 --test-name-pattern "does not replay an accepted dispatch|recovers a completed handoff" test/runtime-worker-conversation-turn.test.ts
```

These isolated local tests passed: Worker boundary `6/6`, Worker recovery `2/2`. They use mock Worker events and do not prove a Provider request receipt. Runtime Worker harness `effect_receipt` is a completed **tool effect** record with a tool-call id and output digest, not a model Provider request acknowledgement, so it cannot decide whether an ambiguous model request may be replayed.

## Missing Binding

The three durable entities have no common identity: reservation has `reservation_id/dag_id/node_id/execution_generation`; AgentRun has `agent_run_id/session_id/metadata.execution_generation`; Worker has `checkpoint_id/job_id/run_id/node_run_id/evidence/job state`. `AgentRun.metadata` has no Worker job/checkpoint ids, and the reservation has no AgentRun/session/request receipt ids. Budget reconciliation can read terminal `usage_summary`, but that is post-completion accounting rather than dispatch proof.

The Worker-boundary DAG adapter reaches the Worker through the normal conversation handler and persisted child Session metadata. Boundary tests show it creates a Worker job, but that identity never reaches the budget reservation.

## Minimal Contract

Do not create another receipt table. Add one immutable dispatch binding to `AgentRun.metadata` and the existing reservation storage: `{ reservation_id, agent_run_id, child_session_id, execution_generation, execution_boundary, checkpoint_id, runtime_job_id, runtime_run_id, runtime_node_run_id, provider_request_key }`. Persist it before dispatch. `provider_request_key` is deterministic from workspace/DAG/node/generation/AgentRun. It is an idempotency identity, not a claim that every Provider offers request deduplication.

| Durable state | Safe recovery |
| --- | --- |
| no AgentRun/binding | release expired reservation and create a new generation |
| request prepared only | retain budget and show review/abandon action |
| Worker job created but not accepted | fenced redrive of the same job/key |
| Worker job accepted, not terminal | reattach and wait; never create a new request |
| terminal evidence and usage | project once and commit exact generation |
| terminal state with missing result | waiting_human, preserve evidence |
| in-process Provider without receipt | waiting_human; no blind replay |

The projection should expose `agent_dag_recovery_dispatch_receipt_required`, reservation and run identities, retained budget, and one real next action. It must not claim whether a Provider call occurred when durable data cannot prove it.

## Required Acceptance

1. Kill after binding persistence but before Worker dispatch: restart reuses one created job identity.
2. Kill after Worker accepted event: restart reattaches without a second Provider request.
3. Kill after terminal evidence before budget projection: restart projects and commits the exact generation once.
4. In-process Provider control: ambiguous request stays waiting_human.
5. Two runners: stale lease cannot attach or settle a newer binding; all reads enforce workspace and Session identity.

Provider-level closure requires a harness exposing persistent request acknowledgement or resumable server-side turn id. Without it, waiting for review is the only defensible in-process Provider behavior.
