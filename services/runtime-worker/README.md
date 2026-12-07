# My Mate Runtime Worker

The Runtime Worker is a standalone daemon used by the Control Plane's Docker
runtime. It connects to the Manager over WebSocket, registers capabilities,
acknowledges jobs, executes a harness, emits ordered worker events and evidence,
and exits when its lease is released.

## Optional browser image

Browser-based workspace checks on Alpine require a native musl Chromium, not
Playwright's downloaded glibc build. Build the optional image after the base Worker:

```sh
docker build -f services/runtime-worker/Dockerfile.browser -t my-mate-runtime-worker:0.1.0-browser .
```

Set `MY_MATE_RUNTIME_WORKER_IMAGE=my-mate-runtime-worker:0.1.0-browser` before
starting the Control Plane. The image exposes `CHROME_BIN`,
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, and `E2E_CHROMIUM_EXECUTABLE_PATH`;
Playwright configurations must use that executable explicitly. APK signatures
remain required. The isolated Human Loop launcher checks an actual headless
launch under the non-root, read-only, no-network command sandbox before any
Provider configuration is copied or model calls are made. Chromium uses
`--no-sandbox` inside that outer container boundary; this does not disable
the container's capability, privilege, filesystem, or network restrictions.
A successful launch is an environment check, not a business E2E pass.

## Egress policy

Set `MY_MATE_RUNTIME_WORKER_EGRESS_MODE=allowlist` together with a comma-separated
`MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST` containing exact hosts or `host:port`
entries to restrict Node/SDK `fetch` calls. The Control Plane passes these
values to provisioned workers. `unrestricted` is the development default and
requires an explicit `MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=1` in
production; a production Worker otherwise refuses to start. Docker networking
and arbitrary child-process traffic, including compatibility command harnesses,
still need a host firewall, egress proxy, or CNI policy; the application guard
does not claim to replace those controls.

The stock image is built with a semantic-version tag rather than `latest` and
publishes version, image reference, Git revision, build time, and source through
`GET /health` and Worker registration metadata. The same values are stored as
OCI image labels. It uses the official Node 22 Alpine base and prunes build-only
dependencies before the runtime stage; custom provider images must pass the
same SBOM and Critical vulnerability gate.

## Harnesses

- `local`: deterministic workspace artifact and success handoff.
- `codex`: built-in Codex app-server JSON-RPC harness. The stock Worker image
  includes the pinned Codex binary.
- `claude-sdk`: built-in `@anthropic-ai/claude-agent-sdk` harness.
- `glm`: the Claude Agent SDK harness pointed at a GLM
  Anthropic-compatible endpoint, default model `glm-5.2`.
- `kimi`: Kimi command/stream-json compatibility harness.
- `deepseek-harness`: the official DeepSeek Harness (DSH) in its dedicated Linux Worker image.

### Run a DeepSeek Harness Agent

Build the image from the repository root on a Docker host with Linux Landlock ABI 3 or later.

```sh
docker build --target deepseek-harness --build-arg MY_MATE_RUNTIME_WORKER_IMAGE=my-mate-runtime-worker:deepseek-harness -f services/runtime-worker/Dockerfile -t my-mate-runtime-worker:deepseek-harness .
```

Start the Control Plane with the Docker Worker dispatcher (`MY_MATE_RUNTIME_DISPATCHER=docker-worker`).
Set `MY_MATE_DEEPSEEK_WORKER_IMAGE` on the Control Plane if your Docker host uses a different image tag.
Include the pinned model endpoint in the Worker's production egress policy. For example, a firewall allowlist
for the official API would include `api.deepseek.com:443`. The existing Manager connectivity rules still apply.
The image supplies the official DSH release `0.2.2-rc.5` and its own Node 24 interpreter.
The Worker checks its installation and kernel sandbox before advertising this harness.

In Studio, open the Agent editor, choose **DeepSeek Harness · Worker** under **Recommended settings → Model routing**,
and pin a verified Chat Completions connection and model. Publish the Agent and assign it a text analysis or review node.
The published Agent version stores `runtime_policy.executor = "deepseek-harness"`. Its
`model_policy.provider_connection_id` and `model_policy.model` identify the pinned model route and credential.
My Mate can gate the node on approval, supply upstream results as text, and pass its answer to the next reviewer.
Each execution starts a private DSH session with an empty workspace and zero tools. My Mate retains the Worker receipt,
usage when reported, and terminal evidence. An interrupted accepted turn requires review before another model request.

To replay the mixed DAG on Windows, point `MY_MATE_TEST_WORKFLOW_CLAUDE_BIN` and/or
`MY_MATE_TEST_WORKFLOW_CODEX_BIN` at signed-in native CLIs and set `MY_MATE_TEST_WORKFLOW_DEEPSEEK_DOCKER=1`.
If Docker runs in a dedicated WSL distribution, also set `MY_MATE_TEST_WORKFLOW_DOCKER_WSL_DISTRO` to its name.
From `services/control-plane`, run
`node --experimental-sqlite --import tsx --test --test-name-pattern "mixed DAG" test/orchestration-protocol-reviewer-coverage.test.ts`.
The DSH process uses a loopback model fixture inside Docker. Each enabled Desktop reviewer uses its own signed-in provider.

Codex and Claude no longer use one-shot commands by default. Set
`MY_MATE_CODEX_HARNESS=command` or `MY_MATE_CLAUDE_HARNESS=command` together
with the corresponding `MY_MATE_*_COMMAND` only for compatibility with a
custom command adapter.

Conversation jobs may include a `tool_bridge` manifest. Codex app-server
receives its registry schemas as dynamic tools; Claude/GLM Agent SDK receives
an in-process `conversation` MCP server. Calls use `worker.tool_request` and
`worker.tool_result` on the existing authenticated Worker socket. Control Plane
checks the active job, assigned Worker lease, turn fence, session/workspace,
and frozen tool ceiling before calling `executeConversationTool`. Browser,
Desktop and session-scoped Computer Use MCP tools retain their normal grants,
approval, ownership and Desktop result attestation. The Worker never receives
the Desktop bridge credential.

Request IDs and receipts are saved with the Runtime Job before execution.
Duplicate IDs reuse the same result; changed arguments are rejected. A pending
request after recovery has an unknown outcome and requires review. Requests
are never queued or replayed on reconnect; disconnect/cancel aborts the pending
native turn and invalidates its results. Compatibility command harnesses and
transport paths without an executor reject bridge jobs explicitly. Rebuild the
Worker image to advertise `conversation.tools` before dispatching these jobs.

Screenshot results hydrate only session-owned, MIME/digest-verified attachments
at the response boundary (at most four images and 8 MiB total). Native Codex
receives `inputImage` blocks; Claude/GLM receives MCP image blocks. Durable tool
receipts and Worker evidence retain attachment references, never these image
bytes. Recovered receipts recheck attachment integrity before delivery. The
canonical per-turn web cache, duplicate navigation checks and navigation limits
also apply to bridged calls and are restored from completed action receipts.

This bridge does not change Codex built-in tool admission: app-server cannot
enforce a finite budget before every native tool starts. Finite-budget Codex
turns still require the Direct execution boundary. On supported Claude/GLM SDK routes, a
pre-tool hook checks native tools and MCP handlers check bridged tools before execution.
Bounded turns require the verified bundled CLI and a host policy that preserves these checks.
Routes with an unknown hook policy report the finite budget as unsupported.

Compatibility command harnesses receive the normalized task prompt on stdin. The complete
`RuntimeWorkerJob` is written under `.my-mate/jobs` in the mounted workspace,
and its path is exposed as `MY_MATE_RUNTIME_JOB_PATH`. Stdout is persisted as a
workspace artifact and included in the success handoff.

Codex app-server notifications and Claude/GLM Agent SDK messages are consumed
as native streams. Kimi compatibility stdout is consumed as JSONL while its
process is running. Stateful Provider adapters aggregate token deltas into
complete text or thinking blocks and preserve stable tool call/result
correlation.
If no known native record is recognized, the command/bridge result uses the
synthetic compatibility path instead of claiming native evidence.

## Evidence Protocol V2

Harnesses execute through the streaming `HarnessClient.execute(job, emit,
signal, context?)` contract. The optional context holds the scoped tool
executor. The Worker assigns every emitted record:

- `evidence_schema_version=2` and a monotonic per-job sequence
- provider/model/native-event source metadata
- trace/span/tool-call correlation metadata
- explicit input/output references and nullable usage

Local and unrecognized command fallbacks are explicitly marked
`synthetic=true`. Recognized Codex, Claude SDK, GLM, and Kimi events use
`synthetic=false`. If a recognized stream omits usage, the Worker appends a
synthetic unavailable-usage marker; it never invents zero token counts or cost.

Evidence is redacted before WebSocket transport. Inline payloads above 32 KiB
are written under `.my-mate/evidence` in the mounted workspace and replaced by
a digest, byte size, and workspace reference. The Control Plane performs a
second redaction pass before persistence.

## Environment

- `MY_MATE_MANAGER_WS_URL`
- `MY_MATE_WORKER_ID`
- `MY_MATE_WORKER_TOKEN`
- `MY_MATE_WORKER_LEASE_ID`
- `MY_MATE_WORKSPACE` (defaults to `/workspace`)
- `MY_MATE_WORKER_CAPABILITIES` (comma-separated additions)
- `MY_MATE_RUNTIME_WORKER_VERSION`
- `MY_MATE_RUNTIME_WORKER_IMAGE`
- `MY_MATE_BUILD_REVISION`
- `MY_MATE_BUILD_DATE`
- `MY_MATE_BUILD_SOURCE`

Recorded adapter fixtures run with the normal test suite. A real provider call
is disabled by default. To enable it, set
`MY_MATE_RUN_LIVE_PROVIDER_TESTS=true`, choose `MY_MATE_LIVE_PROVIDER`, and set
the matching command or Harness-specific credential variables. `MY_MATE_LIVE_MODEL` is an
optional source label. Missing live configuration fails clearly once the gate
is enabled.

Agent Harness configuration:

- Codex: `MY_MATE_CODEX_BIN`, `MY_MATE_CODEX_MODEL`, and optional
  `OPENAI_API_KEY`/`CODEX_API_KEY`; an existing Codex agent session is also
  supported for host-side acceptance.
- Claude: `MY_MATE_CLAUDE_MODEL`, `ANTHROPIC_API_KEY`, and optional
  `ANTHROPIC_BASE_URL`.
- GLM: `MY_MATE_GLM_ANTHROPIC_BASE_URL`, one of `GLM_API_KEY`, `ZAI_API_KEY`,
  or `ZHIPU_API_KEY`, and optional `MY_MATE_GLM_MODEL` (default `glm-5.2`).
- Docker secrets are passed by name through
  `MY_MATE_RUNTIME_WORKER_PASSTHROUGH_ENV`; secret values are not embedded in
  the persisted Runtime Job.
- TLS-inspecting environments may set `NODE_EXTRA_CA_CERTS` to a trusted public
  CA bundle. Docker Agent Harness acceptance copies that bundle into its
  isolated workspace; TLS verification remains enabled.

The repository-level credential-aware acceptance runner selects configured
Provider and model-judge lanes, records secret-safe evidence, and remains
separate from the deterministic suite:

```bash
npm run live:acceptance
MY_MATE_LIVE_PROVIDERS=auto MY_MATE_LIVE_JUDGE=auto npm run live:acceptance -- --require-configured
```

With no selected credentials or harnesses, the first command records `skipped`
without making a model request. See `config/live-acceptance.json` and
the maintained live-acceptance commands in the root package manifest.

Build and verify:

```bash
npm run runtime-worker:image
npm run runtime-worker:verify-image
npm --prefix services/runtime-worker test
npm run runtime-worker:smoke
MY_MATE_DOCKER_LIVE_PROVIDERS=auto npm run runtime-worker:agent-harness-smoke
```

The Agent Harness smoke runs inside the built Worker image. It passes credentials
to Docker by environment variable name, keeps them out of `RuntimeWorkerJob`, and
requires workspace-derived output, correlated native tool evidence, and usage.

## Known Limitations and Deferred Work

The production Linux image requires Landlock ABI >= 3 in addition to Docker. Native harness processes use the fixed static helper; unsupported kernels fail execution. Windows and macOS native execution do not receive this Linux policy. Provider-specific live certification still requires actual credentials and endpoints. Run `npm run runtime-worker:sandbox-smoke` after building; see [security and execution boundaries](../../SECURITY.md#execution-and-service-boundaries).
