# Doc 144 implementation progress

Date: 2026-09-23

This note records the changes made while continuing the Doc 144 plan. The
repository contains unrelated historical uncommitted changes, so this note
lists only the files and tests changed for this slice.

## Completed in this slice

### C-09: HTTP Conversation entry uses the shared turn executor

`POST /api/sessions/:sessionId/messages` now calls the same protected turn
coordinator used by streaming turns. A regression test covers a tool-driven
workspace edit and checks its durable Change Set and `waiting_human` state.
The test mock now speaks Anthropic SSE, matching the actual shared streaming
transport instead of the retired JSON-only HTTP provider path.

The HTTP route still owns request validation, its Turn lease/heartbeat, and
response serialization. The provider loop, checkpoint, tool authorization,
completion contract, and workspace finalization now run in the shared path.

### C-18: closed turn outcomes

`services/control-plane/src/conversation-turn-outcome.ts` defines a closed
`TurnOutcome` union and the exhaustive `checkpointStatusFor` mapping. Missing
or unknown completion evidence is classified as resumable/incomplete; it can
never fall through to `completed`.

`app.ts` now uses the classifier when projecting the terminal status returned
to HTTP/SSE recovery callers.

Regression coverage is in
`services/control-plane/test/conversation-turn-outcome.test.ts` and covers:

- missing completion evidence;
- explicit satisfied completion;
- blocked, budget, interruption, and failure outcomes.

### C-20: command harness boundary hardening

`services/runtime-worker/src/harness/command.ts` now:

- parses the configured command into argv and starts it with `shell: false`;
- passes a minimal base environment plus explicitly generated `MY_MATE_*`
  variables;
- rejects sensitive variables in job-provided environment values;
- keeps the command path compatible with quoted Windows executable paths.

`services/control-plane/src/node-provisioner.ts` now rejects sensitive or
malformed names in `MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV` before Docker
provisioning.

### C-05: Conversation commands use the shared Docker lifecycle

Conversation workspace commands now use `docker-container-lifecycle.ts`, the
same create/start/inspect/log/force-remove lifecycle used by Artifact Worker.
The command tool passes the Conversation AbortSignal through to the container
runner, and cleanup errors remain visible as operation failures. OOM and
external-stop exit classifications are preserved.

### C-04: shared workspace path guard

`workspace-path-guard.ts` is wired into Conversation workspace resolution and
writes, Artifact Worker output validation, and durable artifact publishing.
The focused path/coding/artifact test slice has passed in this worktree.

### C-12 / C-21: larger result pages and user-message attribution

`tool_result_read` now permits digest-verified stable pages up to 16 KiB, and
the serialized response cap and tool schema match. Context snapshots now put
only durable Session messages authored as user messages into `user_messages`;
transport-level user-role instructions are kept out of that attribution list.

## Verification

- `services/control-plane`: TypeScript check passed.
- `services/control-plane/test/conversation-turn-outcome.test.ts`: 3 tests passed.
- `services/control-plane/test/runtime-dispatcher.test.ts`: 30 tests passed.
- `services/runtime-worker/test/worker-runtime.test.ts`: 11 tests passed.
- `services/runtime-worker`: TypeScript check passed.
- `services/control-plane`: TypeScript check passed after HTTP/lifecycle changes.
- `conversation-coding-workspace.test.ts` + `docker-container-lifecycle.test.ts`:
  39 tests passed.
- focused path guard, provider-loop, turn outcome, and result-reader tests:
  47 tests passed across the focused invocations.
- Runtime Worker harness suite: 61 passed, 1 skipped.

## Remaining work from Doc 144

This slice does not claim the full Doc 144 plan. In particular, HTTP-specific
outcome matrix coverage across cancellation, Provider failure, budget limits,
and required-tool failure remains incomplete. C-04 still needs Windows
junction/TOCTOU/hardlink adversarial coverage. C-17 container garbage
collection and late-create recovery remain open. Managed Provider credentials
are still supplied to the Runtime Worker through the existing env-file path;
moving that flow to a short-lived Control Plane proxy token needs an end-to-end
provider fixture and restart test.

The public network contract is also still backward compatible with
`public_unrestricted` for existing local development paths. The firewall-only
production default needs to be changed with its own compatibility and Docker
smoke suite rather than silently changing this slice. Context spill/origin,
provider trace replay, evaluation, multi-Agent cancellation cascade, and
Windows Docker adversarial acceptance are also still open.
