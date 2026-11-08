# Control Plane

The Control Plane is the source of truth for My Mate tasks, agent definitions,
orchestration decisions, DAGs, schedules, approvals, memory, artifacts, and
runtime evidence. Clients use it through the API Gateway; Desktop starts it as
a managed local service.

## Runtime model

The active runtime is native to My Mate:

- `AgentDefinition` describes an agent's role, model binding, skills, tools,
  memory policy, budget, and autonomy policy.
- `AgentBindingSnapshot` freezes the effective definition used by a task or DAG
  node so later edits cannot change an in-flight run.
- `MissionSpec -> OrchestrationDecision -> DagProposal -> AgentDag` is the
  canonical planning and compilation path for direct, template, dynamic, and
  manually edited execution.
- `AgentRun`, `AgentTask`, `AgentResult`, and artifact references record the
  durable parent-child execution lifecycle.
- `RuntimeWorkerJob` is the provider-neutral dispatch contract.

Legacy profile, workflow, and provider-specific records are accepted only at
storage migration boundaries. New writes always use the native contracts.

## Execution targets

- `local` executes trusted, bounded operations on the Desktop-selected
  workspace through capability-scoped bridges.
- `docker-worker` executes risky or isolated work inside the pinned Runtime
  Worker image with an explicit workspace mount.
- Provider harnesses run model-native agent loops for Codex, Claude Agent SDK,
  Anthropic-compatible GLM, and Kimi while emitting the same evidence protocol.
- Artifact Worker handles document, spreadsheet, PDF, and other generated-file
  workloads in an isolated container.

The runtime target does not own orchestration state. Scheduling, retries,
approvals, leases, cancellation, checkpointing, compaction, and recovery remain
Control Plane responsibilities.

## Main surfaces

- sessions and conversation tools
- Agent V2 definitions, versions, bindings, teams, and capability resolution
- mission interviews, execution-shape decisions, and orchestration policy
- DAG proposals, compiled DAGs, leases, gates, patches, and run supervision
- workspace authorization, change sets, review, diff, and artifact publishing
- user schedules, model selection, notifications, and scheduled execution
- memory recall, extraction, checkpoints, recommendations, and policy
- skills, plugins, MCP registrations, browser capabilities, and governance
- diagnostics, traces, scorecards, replay, recovery, and cost projection

## Storage

File-backed JSON is the default development backend. SQLite is available for
durable local deployments. Runtime storage is rooted by
`MY_MATE_CONTROL_PLANE_DATA_DIR`; packaged Desktop supplies a directory under
its user-data location.

Sensitive credentials are never persisted in provider records. Connections
store credential environment-variable references, and Desktop/runtime hosts
resolve the values at execution time.

## Development

```powershell
npm install
npm run check
npm test
npm run build
npm start
```

Run these commands from `services/control-plane`. From the repository root,
`npm run check` and `npm test` cover all active packages.

Important development environment variables:

- `MY_MATE_CONTROL_PLANE_PORT`
- `MY_MATE_CONTROL_PLANE_DATA_DIR`
- `MY_MATE_EXECUTION_ADAPTER=local`
- `MY_MATE_ENABLE_LOCAL_EXECUTION=true`
- `MY_MATE_RUNTIME_DEFAULT_TARGET_KIND=local|docker-worker`
- `MY_MATE_RUNTIME_WORKER_IMAGE`
- `MY_MATE_RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE`
- `MY_MATE_RUNTIME_WORKER_NETWORK`
- `MY_MATE_RUNTIME_WORKER_MANAGER_WS_URL`
- `MY_MATE_RUNTIME_WORKER_EGRESS_MODE`
- `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST`
- `MY_MATE_ARTIFACT_WORKER_IMAGE`
- `MY_MATE_DESKTOP_BRIDGE_TOKEN`

## Docker Firewall Allowlist

Set `MY_MATE_RUNTIME_WORKER_EGRESS_MODE=firewall_allowlist` and provide a
comma-separated `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST` of exact
`host:port` entries. Every entry must include its TCP port, including standard
ports such as `api.example.com:443`; bare hosts and URL paths are rejected.
The Manager endpoint is included automatically. The
provisioner resolves every approved hostname before startup, starts a trusted
keeper container with `NET_ADMIN`, installs exact IP-and-port firewall rules,
and starts the unprivileged worker in that keeper's network namespace. Set
`MY_MATE_RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE` to the operator-controlled
keeper image; it is never taken from a job's worker image. The default keeper
image is `MY_MATE_RUNTIME_WORKER_IMAGE`.

The security boundary is the resolved addresses pinned for each lease, not the
domain names themselves. DNS changes do not update an active lease; release
and provision a new worker to resolve and allow new addresses. Docker's
embedded DNS address is rejected during resolution, and the worker receives a
read-only pinned hosts file instead of Docker network aliases.

Run the real Docker checks after building the Runtime Worker image:

```powershell
node scripts/runtime-worker-firewall-keeper-smoke.mjs
node scripts/run-control-plane-script.mjs runtime-worker-firewall-provisioner-smoke.ts
```

The keeper smoke proves IPv4 and IPv6 default-deny behavior, exact
IP-and-port allowlisting, blocked Docker DNS, Node and child-process requests,
BusyBox requests, worker inability to edit firewall rules, failed keeper
cleanup, and removal of all containers and both networks. The provisioner
smoke proves that the worker reaches the Manager WebSocket through the pinned
namespace and that release removes both worker and keeper.

## Scheduled execution

Schedule triggers and manual `POST /api/schedules/:scheduleId/run` requests
durably admit work before model execution. HTTP 202 returns a run ID and its
current state; it does not mean the task has finished. Retry a lost request
with the same `Idempotency-Key`, then inspect the schedule's `/runs` history.
Triggers coalesced by the concurrency policy keep that same receipt even after
the shared run finishes. A different key represents a new trigger.

The execution queue shares the Control Plane SQLite file even when the
compatibility store uses file-json. It provides atomic occurrence admission,
leases, stale-owner fencing, and a default of three concurrent executions
(`MY_MATE_SCHEDULE_CONCURRENCY`, bounded to 1–8). Keep this SQLite file in
profile backups; JSON-only compatibility exports do not capture in-flight work.
Existing history remains readable. Missed timer slots coalesce into one
invocation; interval timing keeps its original cadence and advances past the
admission time rather than drifting with execution duration.

`concurrency_policy.mode` is `skip_if_running` or `queue_one`; waiting for
approval or recovery still counts as outstanding work. The optional
`max_runtime_seconds` is 1–86400, default 1800. The signal interrupts the turn;
a non-cooperative tool retains its worker slot until it stops, while the run
shows recovery is required. Stale owners cannot overwrite newer results.

`retry_policy` accepts `max_attempts` (1–5, default 1) and `backoff_seconds`
(0–3600, default 30). Automatic retries cover recognized transient failures
before dispatch. Once a turn may have produced side effects, interruption
retains its original session for checkpoint recovery instead of replaying
the prompt. The existing conversation/DAG recovery path continues that task.

Execution rechecks the owner's workspace membership, the submitter's current
permissions, the captured permission ceiling, and pinned model verification.
Legacy schedules without an active owner membership fail closed and need an
authorized owner. No Desktop capability channel is granted to a background
schedule. Notifications use stable IDs and a durable acknowledgment so retries
do not duplicate alerts. Completion follows the saved session/checkpoint state;
a returned conversation turn alone is insufficient.

Scheduled conversations retain their accepted permission and tool ceiling when
continued through HTTP, checkpoint recovery, automatic continuation, or a Runtime
Worker dispatcher. Each continuation rechecks current owner membership and the
captured permission grant. Provider/model overrides cannot replace the accepted
schedule binding, and continuation never grants a Desktop capability channel.
An authenticated legacy schedule/session/run lineage can be imported into the
execution ledger while preserving its IDs and saved Provider selection; missing
or mismatched lineage is rejected.

Recoverable checkpoints remain open even when the session reports a failed turn.
Starting or settling a continuation immediately refreshes the schedule history,
its latest assistant evidence, AgentRun and notification state; the periodic scan
remains the restart and missed-event fallback. HTTP cancellation first persists
its lease marker, then wakes an execution in the same process without waiting for
the lease heartbeat. Other processes read cancellation once per second, separately
from the ownership heartbeat, so a long lease does not delay a stop request.

Pausing or deleting a schedule stops future triggers. Accepted executions retain
their frozen instruction, model and permission ceiling, and can still continue
after trigger deletion while current owner authorization remains valid. Read an
execution at `GET /api/schedules/:scheduleId/runs/:runId`; history also remains
available after deletion. Deleted triggers cannot accept new manual invocations.

`POST /api/schedules/:scheduleId/runs/:runId/cancel` is idempotent. Queued work
is cancelled without dispatch. Running work returns 202 with `cancel_requested_at`
until its actual execution exits; the slot and same-schedule ordering stay held.
Waiting or recoverable work can be abandoned: its checkpoint is superseded and
pending approvals/questions are closed. Terminal executions are returned unchanged.
Cancellation preserves receipts and does not undo completed or uncertain effects.
A previously terminal conversation keeps its historical outcome; the execution
receipt and superseded checkpoint record the abandonment. Studio exposes these
controls in schedule history and on the scheduled task header.

An expired scheduling heartbeat does not release capacity while the original
conversation still holds an active turn lease. Live scheduled continuations in
the observing phase also count toward new queue admissions. Once the turn releases
its lease, a stale queue owner is fenced and dispatched work remains recoverable;
the prompt is not replayed automatically. Repeated liveness checks cannot make an
unchanged expired conversation heartbeat become active again.

Human reply wakeups carry a fresh opaque revision on every submission. A worker
acknowledges only the revision it read, so processing an older batch cannot remove
a newer wakeup. Tokens are never reused after deletion and reinsertion. Existing
SQLite outbox rows are upgraded in place without dropping pending work.

Studio tracks the visible schedule history or scheduled task until it settles,
with a 1–5 second polling interval and slower retries during network failures.
Cancellation returns its durable receipt immediately; it does not keep unrelated
controls busy while execution drains. Hidden pages, closed views and workspace
switches abort obsolete status reads. Late responses cannot repopulate another
workspace; returning to the view reads current state again.

Downloaded PDF/XLSX text extraction runs in a disposable Node subprocess. PDF.js
loads native canvas code whose faults in Windows worker threads can terminate the
host. A process boundary contains those faults. Parsing keeps the 2 MiB input,
16 MiB expanded workbook, 100,000 character output and 10-second time bounds, with
a 128 MiB V8 old-generation heap limit. These are extraction limits, not an OS
sandbox or a cap on native RSS. Parser output is accepted only after clean exit;
diagnostics are discarded because they may contain untrusted document content.

## Verification

The Control Plane test suite covers:

- storage migration into native Agent bindings
- direct, template, dynamic, and manual DAG compilation
- schema validation, leases, retries, cancellation, and recovery
- Desktop workspace authorization and reviewed change application
- conversation tool convergence, context compaction, and long-task checkpoints
- schedule creation and time-driven execution
- memory extraction and recall policy
- provider-neutral Runtime Worker dispatch and artifact publication

The repository release checks additionally reject retired adapter sources,
provider harnesses, fixtures, and schemas from Desktop staging.

## Known Limitations and Deferred Work

Execution boundary convergence and the remaining storage cutovers are tracked separately.

Conversation automatic resume and Worker/DAG dispatch use `conversation-turn-coordinator`; artifact and Provider transport domains have separate modules. Command/Skill large output uses the shared execution-runtime capture and authorized `tool_result_read` stream pages. Production Command, Skill and Workspace Service processes require the Linux Landlock helper inside Docker. See [security and execution boundaries](../../SECURITY.md#execution-and-service-boundaries) and the [execution package](../../packages/execution-runtime/README.md) for limits.
