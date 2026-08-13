# Long-task release candidate handoff — 2026-08-12

## Objective

Continue the interrupted release-candidate work in `C:\project\my-mate`:

1. Finish long-task Provider circuit breaker, fallback, and pause semantics.
2. Finish checkpoint lineage and protocol fixes.
3. Make Control Plane and root regression suites green.
4. Diagnose and fix the Workflow/DAG behavior exposed by Session `sess_20260812T060548252Z_000_60bl25`.
5. Audit the large dirty worktree, split it into reviewable commits, and run Desktop plus one real long-task DAG E2E.

## Repository state and safety constraints

- Branch: `codex/long-task-release-candidate-20260812`
- HEAD was not changed during this continuation.
- The worktree contains about 360 modified/untracked entries and roughly 38k inserted lines from several prior workstreams.
- Do **not** use `git reset --hard`, `git checkout --`, `git clean`, or overwrite unrelated changes.
- Do **not** stage with `git add -A`.
- Preserve the existing first-byte timeout/body-chunk replay logic, `throwIfProviderStreamError`, early selected-model assertion, Agent DAG cross-record invariants, and Planner structural validation.
- Never commit Provider secrets, cookies, Desktop runtime data, `services/control-plane/data`, `__pycache__`, `.pyc`, temporary logs, old failed E2E evidence, or user screenshots unless explicitly selected as product assets.

## Work already implemented

### Provider resilience

- Added `services/control-plane/src/provider-circuit-breaker.ts`.
- A complete Provider round failure is counted only after transport retry is exhausted.
- Three consecutive transient failures open a route for 60 seconds; half-open probing is supported.
- Fallback is limited to timeout, 429/5xx, network failure, and retryable stream interruption.
- 401/403, model mismatch, cancellation, tool errors, and contract errors do not trigger fallback.
- Fallback is allowed only before visible body output and before tool side effects.
- `fallback_models` are preferred; eligible verified same-Provider/protocol/endpoint Connections can be used when the binding is not pinned and escalation is allowed.
- AgentRun and Conversation evidence record the actual Connection/model, failed routes, and fallback reason.

### Long-task budget and checkpoint lineage

- Added `services/control-plane/src/long-task-budget-clock.ts`.
- Only `in_progress` time consumes active wall-clock budget; `resumable`, `waiting_human`, and terminal states freeze it.
- Each resume creates a new checkpoint ID, atomically supersedes its parent, fills `resume_from_checkpoint_id`, and inherits cumulative runtime/token accounting.
- Session aggregate counts only the newest cumulative record in each lineage.
- Startup recovery normalizes and supersedes lagging orphan non-terminal records.

### Protocol fixes

- Malformed SSE frames are skipped and counted; later valid frames continue.
- Reported and estimated input tokens are stored separately instead of summed into `input_tokens`.
- Added nullable cache-read, cache-write, and reasoning token fields.
- Planner supports `providerConnectionId`, verified managed/environment credentials, configured base URL, AbortSignal, disabled SDK retry, and clamped token/timeout settings.

## Verification completed before the latest continuation

- `conversation-provider.test.ts`: 17/17
- `task-checkpoint.test.ts`: 8/8
- `planner-llm.test.ts`: 9/9
- Provider-fetch plus the above focused group: 37/37
- Control Plane TypeScript check passed.

## Latest regression findings and edits

The full Control Plane suite was captured to `tmp/control-plane-full-test.log`. Initially it had three failures:

1. WebSocket retry visibility test.
2. `terminal Agent DAG retries only the failed Main Agent summary`.
3. `Agent DAG Gate API exposes pending approval and auto-resumes the durable graph`.

The WebSocket failure was fixed in the worktree:

- `services/control-plane/src/app.ts` now treats `conversation_provider_circuit_open` as a resumable temporary Provider outage, preserves the checkpoint, and stops empty automatic retries after the circuit opens.
- `services/control-plane/test/conversation-websocket.test.ts` now verifies three complete failed Provider rounds, three visible retry phases, one saved-state reply, and no empty retry loop.
- Focused WebSocket test passed 10/10; Control Plane check and `git diff --check` passed at that point.

Test isolation was also improved:

- `services/control-plane/test/helpers.ts` now calls `resetProviderCircuitBreakersForTest()` from `resetTestRoot()` because circuit state is process-local and must not leak between test scenarios.
- This fixed the Gate API test.

Current full Control Plane status:

- Command: `npm test *> tmp/full-after-helper.log` from `services/control-plane`.
- Exit code: 1.
- Only remaining failure: `terminal Agent DAG retries only the failed Main Agent summary` in `services/control-plane/test/agent-orchestration.test.ts` around the test named above.
- Actual second aggregate attempt returns 502 with `The model service is temporarily unavailable. This Turn is paused and all Task state is saved; continue later.` instead of succeeding after the test mock switches from 503 to success.
- Do not simply weaken the assertion. Determine the intended manual retry semantics. A manual aggregate retry should be able to probe/recover the previously failed route without rerunning completed DAG nodes, while ordinary automatic retries must still respect an open circuit.

Useful commands:

```powershell
cd C:\project\my-mate\services\control-plane
node --import tsx --test --test-force-exit --test-concurrency=1 test/agent-orchestration.test.ts *> ..\..\tmp\agent-orchestration-test.log
rg -n "not ok|failureType|# fail" ..\..\tmp\agent-orchestration-test.log
npm test *> ..\..\tmp\control-plane-full-test.log
```

## Session-specific diagnosis

Session: `sess_20260812T060548252Z_000_60bl25`

The live Desktop services were reachable through Studio/Gateway at `http://127.0.0.1:6374`. The session detail was saved temporarily as `tmp/session-6374.json` for diagnosis; do not commit that file.

### What actually happened

- User asked for three Agents to research domestic and international children's picture-book Apps in parallel, then compare results.
- Task execution preference remained `auto`.
- The first `dag_propose` action failed with:
  - `invalid_arguments`
  - `dag_propose arguments must have required property 'template_id'.`
- The failed persisted action did not contain a valid `nodes` alternative at the validation boundary, so the `anyOf(template_id | nodes)` schema reported its first missing branch. Improve validation messaging so it reports that one of `template_id` or `nodes` is required, rather than misleadingly demanding only `template_id`.
- The next `dag_propose` built the intended three-research-node plus synthesis graph, but was rejected with:
  - `durable_workflow_authorization_required`
  - `The Task does not cross the durable Workflow threshold...`
- The model then used three `delegate_task` calls. They succeeded and created three independent DAGs with `delegate:` idempotency keys. This is why Studio displayed **Delegated**.
- `Delegated` is the execution shape selected by policy for temporary parallel Sub-Agent work. It is not a Workflow name and does not itself mean failure.
- The request never obtained one canonical confirmed `DagProposal -> AgentDag` containing the three parallel research nodes, downstream synthesis, and Reviewer nodes.
- The visible progress text `Proposing complete Agent DAG failed` is generated by `progressSummary()` in `services/control-plane/src/conversation-tools.ts` for a failed `dag_propose` action. It refers to the two failures above, not to the later delegated DAG execution.

### Runtime failure after delegation

The selected exposed DAG was:

- DAG: `agent_dag_49c2b638-1ef3-4ed2-8253-650dd6635854`
- Idempotency key: `delegate:child-overseas-reading-subscription-research-v1`
- Node: `node_b231818a-ced0-48a0-9021-21ececfe7dc2`
- AgentRun: `agent_run_cdba6e71-0f43-4957-8134-71a28e008648`
- Provider/model: `quya-chatgpt` / `gpt-5.6-terra`
- Terminal status: `failed`
- Error: `agent_task_tool_budget_exhausted`
- Message: `Agent Task reached its 30-round tool budget.`
- Reviewer verdict: null
- Artifact count: 0

The event stream shows many repeated failed `web_search` actions. The partial Agent text explicitly says live pages were blocked with `web_url_private_blocked`. The Agent continued searching until the 30-round budget was exhausted instead of stopping with a bounded evidence limitation and returning a usable partial result.

There is also a projection inconsistency: the session was eventually marked `completed` and Mission View showed a success tone even though its latest Agent DAG and user-facing summary said `failed`, with no artifacts. This must be fixed so terminal mission/session status and tone follow durable DAG outcome rather than a generic conversation completion marker.

### Why `Delegated` was selected

Relevant code:

- `services/control-plane/src/orchestration-policy.ts`
- `apps/studio/src/task-execution-route-model.js`

Current policy treats a bounded request like “run two/three research agents in parallel and summarize” as temporary `delegated` work unless it also sees explicit durable Workflow/checkpoint/review/recovery signals. Studio faithfully maps `selected_shape === "delegated"` to the label `Delegated`.

For this exact user request, however, rejecting the complete dynamic DAG was harmful: the user asked for an explicit parallel count and a downstream all-results synthesis. That dependency join needs a single canonical graph, otherwise three independent delegated DAGs have no durable combine barrier and no guaranteed final synthesis. The policy should distinguish:

- Independent bounded specialist calls with no join: `delegated`.
- Explicit N-way parallel work **followed by an all-results merge/review/final report**: recommend/authorize `durable_dag` Proposal, still requiring explicit confirmation before execution.

Do not change every parallel request into a DAG. Preserve the existing delegated test for simple temporary fan-out and add a separate durable join test.

## Recommended repair order

1. **Finish manual aggregation recovery semantics**
   - Fix the one remaining Control Plane test without disabling the circuit breaker globally.
   - Add a narrowly scoped manual-probe/explicit-retry path if needed.
   - Re-run `agent-orchestration.test.ts`, then full Control Plane tests.

2. **Fix DAG tool validation messaging**
   - In `services/control-plane/src/conversation-tools.ts`, make `schemaValidationMessage()` recognize the root `anyOf` for `dag_propose` and report: “requires either template_id or nodes.”
   - Add a focused test for a call with neither field and preserve calls containing `nodes` only.

3. **Fix execution-shape policy for fan-out plus join**
   - Update `services/control-plane/src/orchestration-policy.ts` using clean Unicode regexes; this file currently contains visibly mojibake legacy regex fragments, so avoid copying them.
   - Add a signal such as `parallel_join_or_synthesis` when explicit multi-Agent parallel work is followed by summarize/merge/compare/review/final-report language.
   - Give that signal enough durable score to authorize a dynamic Proposal, but do not auto-confirm or start it in assisted mode.
   - Extend `services/control-plane/test/orchestration-facts.test.ts`:
     - Simple temporary parallel research remains `delegated`.
     - “Three Agents in parallel, wait for all, synthesize comparison/final report” becomes recommended `durable_dag`, selected shape null, Proposal source dynamic.
   - Add/adjust Studio route-model coverage so the UI explains `Delegated` as temporary Sub-Agent fan-out and `Dynamic DAG` as a reviewable coordinated Workflow.

4. **Bound repeated failed Web research**
   - Inspect `services/control-plane/src/web-network.ts`, Web turn-state controls in `conversation-tools.ts`, and Agent DAG budget handling in `agent-dag-runner.ts`.
   - When repeated searches fail with the same durable policy code such as `web_url_private_blocked`, stop repeating equivalent attempts, preserve the real error, and instruct the Agent to return a clearly labeled partial/unverified result or waiting-human state.
   - Do not bypass SSRF/private-network protections.
   - Add a regression proving repeated same-class Web failures cannot consume all 30 rounds without a bounded termination reason.

5. **Fix terminal status projection**
   - A failed Agent DAG with no accepted Reviewer result/artifact cannot leave the parent Mission as success/completed merely because a summary message was written.
   - Add a session-detail/Mission View regression based on a failed delegated DAG.

6. **Run broader regression and release work**
   - Control Plane full test and check.
   - Root `npm run check` and `npm test` with full logs.
   - Audit sensitive/untracked/runtime files.
   - Split commits by functional boundary; never stage the whole tree blindly.
   - Run Desktop E2E.
   - Run one real “parallel children's picture-book App research -> wait for all -> three Reviewers -> final report” long task using verified DeepSeek/Kimi Connections. Confirm circuit/fallback evidence, checkpoint lineage, Reviewer barrier, final artifact, and truthful terminal status.

## Files most relevant to the next GPT

- `services/control-plane/src/provider-circuit-breaker.ts`
- `services/control-plane/src/conversation-provider.ts`
- `services/control-plane/src/provider-fetch.ts`
- `services/control-plane/src/app.ts`
- `services/control-plane/src/task-checkpoint-store.ts`
- `services/control-plane/src/long-task-budget-clock.ts`
- `services/control-plane/src/conversation-tools.ts`
- `services/control-plane/src/orchestration-policy.ts`
- `services/control-plane/src/agent-dag-runner.ts`
- `services/control-plane/src/web-network.ts`
- `apps/studio/src/task-execution-route-model.js`
- `services/control-plane/test/conversation-websocket.test.ts`
- `services/control-plane/test/agent-orchestration.test.ts`
- `services/control-plane/test/orchestration-facts.test.ts`
- `services/control-plane/test/helpers.ts`

## Definition of done

- No Control Plane test failures.
- Root check and tests pass.
- Explicit parallel fan-out plus required join produces a review-ready durable Proposal instead of silently degrading to unrelated delegated DAGs.
- Studio labels and explains the actual execution shape without presenting a failed proposal progress item as the final Task outcome.
- Repeated Web policy failures terminate in a bounded, truthful, recoverable state.
- Failed DAGs cannot project a successful Mission status.
- Desktop E2E passes.
- One real long-task DAG completes through three Reviewer nodes and final report, with sanitized evidence.
- Release-candidate commits are reviewable and the final candidate worktree is clean.
