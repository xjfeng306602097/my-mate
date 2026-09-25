# Multi-agent and extensibility review (2026-09-15)

Scope: static source review plus isolated existing tests. No app start, product data access, or real provider calls. Dirty working tree was treated as the review target. `ponytail` review rule was applied: claims below follow the shortest trace to an executable boundary.

## Scores

| Area | Score | Basis |
|---|---:|---|
| Multi-agent lifecycle | 7/10 | Durable DAG/task/run/session records, lease fencing, parent cancellation records, child session projection, bounded depth/concurrency/tool/runtime budgets and follow-up/pause/cancel APIs are structurally complete. Cross-process cancellation and worker timeout behavior lack a repeated recovery benchmark. |
| Extensibility (Memory/Skills/Plugins) | 7/10 | Memory policy gates recall/write/delete; Skill manifests, lock/activation policy, digests/signatures, Docker execution and plugin registration are real paths. Scope consistency for Skill scripts and provider/runtime integration need boundary tests. |

The score is independent and does not compare competitors.

## Findings

### P1 — Parent cancellation can leave an already-running child executing

**Trigger/call chain:** cancel a parent DAG while a child DAG is already running in the same process. `AgentDagRunner.cancel()` aborts only `this.controllers.get(input.dagId)` and then calls `cancelAgentDag` ([agent-dag-runner.ts:2204](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2204)). The store recursively marks child DAGs/tasks/runs cancelled ([agent-orchestration-store.ts:985](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:985)), but does not address the child runner's controller. The child heartbeat only observes its own lease cancellation request or lease loss ([agent-dag-runner.ts:2321](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2321)).

**Impact:** persisted state can say child `cancelled` while an in-flight provider/tool turn continues until its own timeout, potentially producing writes/evidence after cancellation. This is a lifecycle truth mismatch and can consume budget or perform side effects after user cancellation.

**Evidence:** static, not reproduced with a live runner/provider. Existing subagent tests cover spawn/list/follow-up/pause and child top-level prohibition, but no parent-cancel-with-running-child assertion was found.

### P1 — Runtime Worker conversation timeout does not cancel the Worker job

**Trigger/call chain:** let the configured conversation turn timeout elapse. The dispatcher timeout calls `finish(null, error)` only ([runtime-worker-conversation-turn.ts:149](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:149)); `cancelJob` is wired only to the caller's `AbortSignal` after dispatch ([runtime-worker-conversation-turn.ts:220](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:220)). `finally` removes listeners ([runtime-worker-conversation-turn.ts:225](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:225)).

**Impact:** the API returns a timeout while the worker can keep running, using provider/tool/runtime budget and possibly writing artifacts. Late events are ignored by this dispatcher, so the caller cannot observe or reconcile the continuing work.

**Evidence:** static plus existing test `Runtime Worker conversation rejects when the configured turn timeout elapses` only verifies rejection and ignored late delta; it does not assert `cancelJob` was called.

### P2 — Skill script workspace mount bypasses Agent path globs

**Trigger/call chain:** invoke `skill_script_run` from a child Agent with restricted `read_globs`/`write_globs`. The tool reaches `runSkillScript` ([conversation-tools.ts:3341](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:3341)). The runner checks only active binding and sandbox-write mode ([skill-script-runner.ts:42](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:42)), then mounts the whole conversation workspace root at `/workspace` ([skill-script-runner.ts:54](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:54)). It does not receive or apply `workspaceScopesForSession`; ordinary workspace tools do apply those scopes ([conversation-tools.ts:3135](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:3135)).

**Impact:** a declared Skill script may read/write paths broader than the child Agent's task-level scope. This breaks the advertised consistency between Agent permission ceilings and extension execution.

**Evidence:** static. Existing Skill tests verify Docker flags, approval, package locking and fail-closed behavior, but no child-Agent glob denial case was found.

### P2 — Parent/child budget accounting is durable per DAG but not a global tree budget

Each DAG starts with independent default policy limits (`max_concurrency: 3`, `max_total_agent_runs: 24`, `max_total_tool_rounds: 256`, `max_runtime_seconds: 7200`) ([agent-orchestration-store.ts:195](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:195), [agent-orchestration-store.ts:315](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:315)). Child DAG creation copies the parent's policy but stores a separate budget ledger; runner reservation is against the current DAG's remaining counters ([agent-dag-runner.ts:2504](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2504)).

**Impact:** nested delegation can multiply effective runs/tool rounds/runtime across a tree even when the parent appears within its own limits. `max_delegation_depth` bounds depth, but there is no demonstrated aggregate tree budget or test proving one.

**Evidence:** static; no provider calls. Treat as a design risk until a nested stress test demonstrates aggregate enforcement.

## What is working

- Child Sessions are created hidden and linked to parent run/session/DAG/task, with pinned binding snapshots and notification routing ([agent-dag-runner.ts:3555](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3555)).
- Lease renewal/fencing aborts on ownership loss; node controllers combine DAG abort and per-task runtime timeout ([agent-dag-runner.ts:2298](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2298), [agent-dag-runner.ts:3508](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3508)).
- Delegation checks requested tools against child binding, parent tools and workspace registry ([conversation-tools.ts:1573](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:1573)).
- Memory policy is applied at recall and mutation entry points; destructive forget always creates a review candidate ([memory-capabilities.ts:228](C:/project/my-mate/services/control-plane/src/memory-capabilities.ts:228)).
- Plugin manifests are validated, entrypoints are kept inside package roots, undeclared capabilities are rejected, and failed loads unregister partial registrations ([plugin-host.ts:469](C:/project/my-mate/services/control-plane/src/plugin-host.ts:469)).

## Minimal acceptance sequence

1. Add a synthetic parent→child runner test: block child provider turn, cancel parent, assert child controller abort, no post-cancel tool/action, terminal events and idempotent replay.
2. Add a Worker dispatcher timeout test with a spy `cancelJob`; assert timeout cancels exactly once and late completion cannot commit output.
3. Thread `workspaceScopesForSession` (or an equivalent scoped workspace materialization) into Skill script execution; test read/write denial for a child Agent glob.
4. Run a nested DAG stress fixture that records aggregate agent runs, tool rounds, runtime and cost across parent plus descendants; define whether limits are per DAG or tree and assert the chosen contract.

## Verification run

Attempted isolated Control Plane tests: `subagent-provider.test.ts`, `runtime-worker-conversation-turn.test.ts`, `skill-host.test.ts`, and `capability-plugin-host.test.ts` with `node --experimental-sqlite --import tsx --test --test-concurrency=1`. The process did not return within the review window, so no pass/fail claim is made; no app or real provider was started.
