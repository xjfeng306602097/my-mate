# ChatGPT Backend P0 Closure (2026-08-04)

## Scope boundary

This workstream owns Control Plane, OpenAPI/shared types, and root test integration. It does not modify the Studio, Desktop, or browser plugin files owned by the parallel Kimi workstream.

The worktree contains unrelated changes from multiple sessions. Nothing in this workstream has been staged or committed, and `services/control-plane/data/**` was not modified intentionally.

## Closed backend gaps

### Explicit DAG intent topology

- Added a shared explicit-topology parser for named dependencies, parallel groups, role groups, arrow chains, English/Chinese dependency syntax, numbered Agent references, and explicit root nodes.
- Planner synthesis uses an explicit graph only when the intent is fully resolved and every task node is covered.
- Proposal conformance now fails closed when an equal-size graph rewrites a declared dependency or parallel constraint.
- Rule-based software delivery keeps its specialized fan-out/join topology.
- Explicit business roles remain hard capability requirements; inferred semantic roles generate node contracts but do not reject an explicitly pinned general-purpose Agent.

### Canonical aggregation facts

The terminal orchestrator message now persists `content.runtime_facts` with schema version 1. The structure is produced by runtime code, not by the synthesis model, and includes:

- DAG status, revision, state revision, and budget usage;
- orchestrator Agent/version, Provider Connection, Provider, and model;
- per-node Agent/version, Provider Connection, model, effective tools, locked Skills, status, attempt, error, artifacts, and verification;
- latest durable route decision and selected Edge IDs.

The model remains responsible only for the user-facing narrative.

### Provider resilience policy tests

- Added deterministic failure precedence: cancellation, Workspace runtime, timeout, Provider configuration, then generic execution failure.
- Covered every retryable transport code.
- Covered `Retry-After` seconds and HTTP-date forms with injected clock/wait functions.
- Covered abort during backoff and retry ceilings.
- Preserved Provider/checkpoint failures ahead of output-contract validation.

### Workspace Change Set apply idempotency

`applyRuntimeWorkspaceChangeSet` now persists an apply record containing:

- stable `idempotency_key`;
- canonical request SHA-256 digest;
- in-progress/completed/failed state;
- terminal success or failure response.

Behavior:

- same key + same request after a successful apply returns HTTP 200 with `idempotency_replayed: true`;
- same key + different actor/comment request returns HTTP 409 `idempotency_conflict`;
- an in-progress duplicate returns HTTP 409 `workspace_apply_in_progress`;
- ownership, Desktop bridge authentication, capability digest, active Binding, source root, and access checks run before an idempotent replay;
- replayed requests skip duplicate session/artifact/memory side effects.

The public OpenAPI request accepts `idempotency_key`, and shared generated types are current.

## Desktop contract for Kimi

For `POST /api/internal/desktop/workspace-change-sets/{changeSetId}/apply`, send:

```json
{
  "desktop_instance_id": "<current desktop instance>",
  "capability_id": "<active workspace capability>",
  "idempotency_key": "<stable key for this user confirmation>",
  "comment": "Reviewed in My Mate Desktop"
}
```

Desktop requirements:

1. Generate one stable key when the user confirms an apply operation.
2. Persist/reuse that key across IPC timeout, reconnect, Control Plane restart, and user retry of the same confirmation.
3. Generate a new key only for a new user confirmation intent.
4. Treat HTTP 200 with `idempotency_replayed: true` as successful completion, not as a duplicate error.
5. Show `idempotency_conflict`, `workspace_apply_in_progress`, and `workspace_binding_invalid` as distinct actionable states.
6. Render `orchestration_summary.runtime_facts` as the factual source for Agent/model/tool/artifact/verification details; do not parse the narrative for those facts.

## Verification

- P0-A/B/C focused serial matrix: 149 passed, 0 failed.
- Long-task, checkpoint, topology, and planner serial matrix: 47 passed, 0 failed.
- `npm run check` in `services/control-plane`: passed.
- `npm test` in `services/control-plane`: passed after isolating each test file in its own process and running wall-clock-sensitive checkpoint/performance files serially.
- Scoped `git diff --check`: passed.

The final root verification and production Desktop E2E remain intentionally deferred until the Kimi-owned Studio/Desktop work is merged into the same candidate tree.
