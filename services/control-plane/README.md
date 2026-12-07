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

New installations default to SQLite KV. File-backed JSON remains supported for
legacy data; relational-primary domains require an explicit cutover and are not
enabled merely by selecting SQLite. Runtime storage is rooted at
`MY_MATE_DATA_DIR`; packaged Desktop supplies a directory under its user-data
location. Use a separate directory when testing migrations or restoration.

Sensitive credentials are never persisted in provider records. Connections
store credential environment-variable references, and Desktop/runtime hosts
resolve the values at execution time.

## Development

Memory retrieval executes its Python/SQLite helper asynchronously. Index writes
are serialized per derived database. The 30-second deadline includes queue
waiting and terminates the helper; automatic recall retains its fail-open
behavior. `MY_MATE_MEMORY_RETRIEVAL_TIMEOUT_MS` can adjust this deadline between
100 ms and 120 seconds. Timeout does not trigger a second rebuild attempt.

Automatic recall gives relevant current-project records priority on
project-specific questions. Short references to a previous procedure use the
preceding user request as the lookup query. Configured embeddings can recover
rephrased or cross-language matches. Automatic recall gives embedding work up
to 1.2 seconds and falls back to the available local evidence when that budget
expires. A later request can retry the provider. An explicit search can warm
document vectors on a cold corpus.

SQLite cache hits use the storage revision and SQLite `data_version`, so writes
from other connections invalidate cached results. Unrelated storage writes also
invalidate conservatively; frequent writes can therefore reduce the cache benefit.
Memory validity/expiry times
also bound cache lifetime. Legacy file-JSON and subprocess storage retain full
content validation. Cold retrieval still scans the corpus; this optimization
does not make large first-time searches constant-time.

From this directory, run `npm run bench:memory -- --sizes 1000,10000,50000
--samples 5 --out ../../output/memory-benchmark.json` to measure a synthetic
SQLite corpus and a loopback HTTP probe sharing the retrieval event loop.
`--baseline <memory-retrieval-index.ts>` compares a saved implementation with
the same fixture. These samples measure local retrieval and responsiveness,
not real-model latency or production percentiles.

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

- `PORT` (standalone default: `4010`)
- `MY_MATE_DATA_DIR` (standalone default: `services/control-plane/data`)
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

## Lifecycle tracing

Native conversation execution records OpenTelemetry spans locally by default. The same persisted
W3C trace context correlates later turns, DAG runs/nodes, approval/human-gate decisions and background Memory
review after process restart. Model spans report provider/model, available token/cache usage, retries,
response headers, first body byte and first streamed output/reasoning timestamps. Tool spans carry
call/action IDs; arguments and results are excluded. Scheduled turns also carry schedule/run IDs. Context preparation, recall and compaction have
separate spans. `ok` means the operation returned; `my_mate.outcome` reports the business result
(`satisfied`, `blocked`, `waiting_human`, etc.). An unfinished span never proves completion.

Streaming round receipts also expose `stream_timing`: time to first content/reasoning,
callback duration, visible chunk count and character count. Callback duration includes local
event delivery and persistence; subtracting it does not isolate remote inference from network
or parsing time. HTTP header/first-byte events include elapsed milliseconds. DAG dequeue events
report time since task creation or its most recent explicit retry was queued. Final delivery
reports input chunks, persisted batches and persistence time. It publishes the first chunk
immediately, then coalesces subsequent chunks for up to 50 ms or 256 characters, flushing before
tool/terminal events. Cursor and event writes commit together.

Task deadlines end the current attempt without automatic resume, including deadlines during
retry backoff. Existing evidence and completed siblings remain available for explicit DAG retry.
Same-agent delegation without an explicit model choice inherits the conversation route, including
when the planner supplies the published Agent version;
specialist and pinned routes retain their configured model. Completion/failure notifications
are persisted, acknowledged and replayed under revalidated workspace authority. A completion
can wake Main while siblings run; terminal success notifications are consumed by final delivery
without an extra coordination summary. Missing authority is recorded as a recoverable incident
and an authorized conversation turn refreshes it; the runtime never invents user authority.
Coordination budgets scale with the number of pending node outcomes, so inspecting several
receipts does not consume the former four-call ceiling. Every coordination attempt still
reserves and settles against the DAG's remaining token, tool and runtime budgets.

Read `GET /api/sessions/{sessionId}/lifecycle-trace?limit=200&after=...` in the active workspace.
The response contains `trace_id`, parent/child span IDs, timings, metadata, events and a cursor.
Refresh pages to see an unfinished span's final state. The local files live under
`<MY_MATE_DATA_DIR>/lifecycle-traces/`; inactive trace directories older than 14 days are pruned on
server startup. These are diagnostic sidecars; checkpoints and approvals remain authoritative.

External export is opt-in. Set these in the environment of the Control Plane/Desktop runtime, then restart:

```powershell
$env:OTEL_SERVICE_NAME = "my-mate-control-plane"
$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "http://127.0.0.1:4318/v1/traces"
```

An OTLP/HTTP JSON receiver such as an OpenTelemetry Collector or Jaeger receives batched spans.
`OTEL_EXPORTER_OTLP_ENDPOINT` is also supported (the exporter appends `/v1/traces`); standard
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` supplies receiver authentication when needed. No receiver is
required for local tracing. `MY_MATE_TRACE_ENABLED=0` or `OTEL_SDK_DISABLED=true` disables new spans.
The integration does not capture prompts, completions, reasoning text, file paths, tool arguments,
tool results, authorization headers or exception messages. It does not inject trace headers into
third-party model requests. Remote Worker internal operations are still represented by their existing
evidence trace; the new SDK spans measure the Control Plane invocation, including its wait for tools.

The adapter keeps evolving GenAI conventions in one place and uses manual instrumentation, following
the [JavaScript SDK](https://opentelemetry.io/docs/languages/js/instrumentation/) and
[OTLP exporter](https://opentelemetry.io/docs/languages/js/exporters/) contracts. Dependencies stay on
the compatible OTel 2.12/0.223 line because this repository supports Node 22.12; OTel 3.1 requires 22.15.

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

### Artifact authorization and recovery

In assisted/autopilot Tasks, the active owner Session's sandbox-write binding
also authorizes Artifact Worker file generation inside that Task. Child Agents
inherit this grant only within the same workspace. Review-first Tasks retain
per-action approval; expired/revoked grants, host operations and public-network
commands retain their existing checks. Action receipts preserve the binding id
without claiming a new Desktop attestation.

PDF/DOCX approval failures open an `artifact_authorization` DAG gate rather than
an evidence-repair gate. Explicit native DAG continuation reuses the saved Markdown only
when the assignment, permissions and pinned dependencies still match; the normal
tool validation and authorization path runs again. Changed inputs require a new
model turn. Unknown execution outcomes and user denials are not replayed.
The Runtime Worker dispatcher retains its normal continuation path; the
prepared-artifact fast path currently uses the native Control Plane dispatcher.

Salary/market research requires live source evidence by default. A model cannot
override the user's request by proposing offline estimates; explicit user
requests for offline analysis remain supported. Existing estimated results stay
in history and do not become verified research merely because a PDF was rendered.

## Research evidence contracts

For a source-backed comparison, list the approved evidence items in each collecting node's `output_contract.research_requirements`. Each item names one scope, indicator and period. Use unique IDs across the plan. Set `required` to `false` for updates the user only wants when available. A plan review shows the checklist before execution.

```json
{
  "research_requirements": [{
    "id": "cedar_latency_2025", "scope": "Package Cedar",
    "metric": "Median response time", "period": "2025", "required": true,
    "unit": "ms", "basis": "Warm cache fixture"
  }],
  "research_source_indexes": ["https://publisher.example/reports"]
}
```

Each node submits `research_findings` in the final JSON object. A verified entry contains `id`, `status`, `value`, `observed_at`, `quote` and the persisted `action_id` for the readable source. Optionally supply `source_label` in the plan when the excerpt must contain a known table row or series label. Use `latest` in the plan for the most recent dated result found in that run. An explicit gap uses `not_found` after a search or read, or `source_unavailable` after a recorded lookup failure. The existing completion gate checks required items and retains source-matched items on continuation. The ledger travels with the pinned AgentResult through the existing dependency reader.

Use `{{research_evidence}}` on its own line in a downstream PDF or DOCX draft with research dependencies. It inserts the approved checklist with dated values, source links and disclosed gaps. Use `{{research:cedar_latency_2025}}` for a fact in the report and `{{research-difference:left_id:right_id}}` for a numeric difference. The difference requires matching metric, observation date, unit and basis. The render gate checks these references and flags literal figures beside declared metric names. The ledger verifies the submitted excerpt against the saved source. Editorial judgments and the relevance of arbitrary prose still require review.

When search yields no usable result, authorized source readers get up to three unread directory links from the approved indexes or same-origin links in pages already read. The next read goes through the usual capability, network policy and budget checks. The Outputs view shows source matches and outstanding items independently of file readiness.

In a `dag_propose` worker node, `optional_workspace_inputs` lists exact workspace-relative paths the user allows to be missing. The approval screen shows these paths. An audited `workspace_read_text` miss for one of them can produce a partial result with the missing path attached, while the remaining acceptance checks still run. Permission errors, undeclared paths and required verification still follow normal recovery. Partial results do not authorize Workspace Apply. When reading dependencies, use their inline citations as given. Request `field=sources` only with the exact digest in that dependency's `sources_manifest`.

Use `required_workspace_inputs` for mandatory text inputs. The approval screen shows them separately and the runtime requires a successful `workspace_read_text` receipt for each path. Conversation-only plans do not infer downloadable files from step prose, and a contradictory explicit file contract prevents approval. Explicitly exclusive dependency lists cannot silently acquire extra direct inputs.

For eligible read-only workflows with a published partial delivery, **Continue after adding files** checks the original workspace and creates an updated run. It snapshots unaffected results without a Provider invocation, runs only the incomplete steps and their downstream consumers, and publishes a new report. The prior report and its result bindings stay available. Complex control flow, review and write workflows require their existing explicit recovery paths.

## Known Limitations and Deferred Work

Web research acceptance restores original successful receipts from the owning
session instead of treating bounded model-facing previews as missing evidence.
Structured recruitment samples are checked against fetched page bodies and metadata,
including city, employer, role, salary and distinct source identity. Search
snippets and loading shells cannot verify samples. A soft Web budget stop does
not invalidate sufficient evidence; hard execution, authorization and required
source boundaries still apply. Static JobPosting JSON-LD is read without script
execution; empty pages may use the existing browser fallback only within the
approved browser capability ceiling. A blocked DAG publishes an idempotent,
explicitly incomplete owner report without satisfying its all-dependency join.
Prose/table reports retain normal Web acceptance; a JSON schema is not imposed
on tasks that did not request one. An explicit concurrency limit in the owner's
request is preserved in the reviewable proposal even when the model omits it.

An empty legacy Agent tool list inherits only the reviewed task ceiling when
neither capability selection nor an explicit delegation policy is present.
Provisioned Agents with explicit empty capability policies remain tool-less;
confirmation rejects requested tools outside their effective authority.
Approving a replacement plan explicitly reopens a terminal Session through
the recovery-to-draft transition before execution. Checkpoints that forbid
automatic resume still require an explicit recovery decision.

Execution boundary convergence and the remaining storage cutovers are tracked separately.

Conversation automatic resume and Worker/DAG dispatch use `conversation-turn-coordinator`; artifact and Provider transport domains have separate modules. Command/Skill large output uses the shared execution-runtime capture and authorized `tool_result_read` stream pages. Production Command, Skill and Workspace Service processes require the Linux Landlock helper inside Docker. See [security and execution boundaries](../../SECURITY.md#execution-and-service-boundaries) and the [execution package](../../packages/execution-runtime/README.md) for limits.
