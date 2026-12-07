# My Mate

`My Mate` is a Desktop/Studio-first agent control platform with one
provider-neutral Native Agent Runtime. Mobile is an experimental companion control surface;
the complete authoring, workspace, and supervision experience lives in Studio
and Electron Desktop. Provider harnesses run through local, Docker, or isolated
workers without introducing a second Agent Runtime.

This repository currently focuses on:

- conversation-first mission planning and runtime intervention
- a persistent DAG control plane with approvals, human input, retries, and recovery
- a shared Manager/Worker protocol with sequenced, idempotent events
- Docker worker provisioning, leases, heartbeats, evidence, handoffs, and cleanup
- Studio and Mobile runtime inspection surfaces
- versioned Agent definitions, immutable bindings, and durable AgentDag execution

## Alpha status and supported scope

My Mate is a developer preview. The recommended entry point is source Desktop
on Windows x64. Linux is used for service CI and Docker execution; macOS Desktop
and mobile store distribution have not been verified for this preview. Signed
Windows installer acceptance is separate from source acceptance.

Use trusted local workspaces. Linux/Docker execution uses the native sandbox
described in [security and execution boundaries](SECURITY.md#execution-and-service-boundaries).
Windows and macOS do not currently provide equivalent native process isolation.
The local Desktop identity is intended for a single user on loopback; see
[security and data handling](SECURITY.md) before operating services on a network.

Provider behavior depends on the configured endpoint and model. Live checks
cover DeepSeek and read-only Local Codex in source Desktop. Full Codex Worker
and Claude acceptance remain incomplete.
Websites can reject retrieval, and multi-source research can take several
minutes or return missing fields. See [retrieval limits](#web-retrieval) for evidence and cache behavior. APIs and local data
formats can change during Alpha; back up your data before upgrading.

## Quick start: Windows source Desktop

Install Git and **Node.js 22.12.0** (npm 10). The repository supports Node 22;
other major versions are rejected by the version check. Run from PowerShell:

```powershell
git clone https://github.com/xjfeng306602097/my-mate.git
cd my-mate
npm run setup
npm run desktop:dev
```

`setup` installs locked dependencies for Desktop and its services, then builds
the shared packages. No root `npm install`, `.env` file, or provider secret is
needed to open the application. Docker is optional for opening Desktop and
conversation setup; Docker-backed task execution requires the worker images
and host support described below. The first install needs network access for
npm packages and Electron.

If your network uses a private TLS certificate authority, configure
`NODE_EXTRA_CA_CERTS` with your administrator's trusted CA PEM file before
installing. Keep certificate verification enabled.

In the first-run setup or model connection settings, add your provider base
URL, protocol, API key and model. Test the connection/model, save it, and choose
the verified model for a new conversation. Send a short greeting first, then
select a workspace before asking for file operations. Real model calls may
incur charges at your provider; no provider credentials are bundled.

Desktop starts Control Plane, Gateway and Studio on loopback ports
6372/6373/6374 and stops its child services when the application quits. Source runtime data
defaults to `services/control-plane/data`; Desktop credentials and preferences
also use Electron's user-data directory. To keep a development launch separate
from an existing profile, set these before starting:

```powershell
$env:MY_MATE_DESKTOP_PORT_BASE = "6472"
$env:MY_MATE_DATA_DIR = Join-Path $env:LOCALAPPDATA "MyMate-alpha-dev/runtime"
$env:MY_MATE_DESKTOP_USER_DATA_DIR = Join-Path $env:LOCALAPPDATA "MyMate-alpha-dev/desktop"
npm run desktop:dev
```

Source startup requires a new process and free ports; an existing instance makes
the command fail explicitly. Exit My Mate from the tray before restarting from
source. With phone access enabled, closing the window keeps it running in the tray.
See the [Desktop README](apps/desktop/README.md)
if Electron is missing, and [CONTRIBUTING](CONTRIBUTING.md) for all-module setup,
checks and local release candidates.

## Memory

Memory is enabled by default. After a chat becomes quiet, My Mate extracts
durable preferences and facts in the background and recalls relevant saved
information in later chats. Guided setup is optional. Uncertain or consequential
automatic changes remain reviewable; Review First stages all automatic writes.
Temporary task state, raw logs and credentials are excluded from automatic capture.

Open **Memory** to search records, see their source conversation, edit, delete
or restore them. Edits check the version read when editing began. Turning Memory
off stops capture and recall while keeping saved records available for management.
Equivalent language, conclusion-first and step-count preferences share one record
and retain their source conversations. Conflicting counts, conditions and unknown
qualifiers stay separate; this is conservative equivalence, not general semantic matching.
Saved language and answer-format preferences act as defaults; explicit instructions
for the current reply take precedence and do not rewrite those defaults.
In a chat, ask to search Memory, correct a saved preference, forget a record,
restore a deleted record, or clean up duplicate/expired memories. Explicit edits
and forgetting execute in Assisted/Autopilot; inferred edits remain candidates.
Cleanup previews compatible duplicates first and soft-deletes only the unchanged preview
plan. Review First uses the Memory page for restore/cleanup application.
The relational SQLite Memory backend applies cleanup as one transaction. The legacy JSON backend can partially
complete; a failure receipt reports the observed deleted records for review.

The **Connect Memory via MCP** disclosure contains a local stdio configuration
for external MCP clients. It uses the installed MCP SDK and the same authenticated
Gateway and canonical store as Studio. Desktop supplies its selected Gateway port.
The default local development identity works with the displayed configuration,
including earlier local records. Token-free mode requires an explicit local flag
and a loopback address; it cannot bypass the Gateway's configured authentication.
For authenticated deployments, set `MY_MATE_MEMORY_API_URL` to the Gateway origin
(standalone default `http://127.0.0.1:4030`), `MY_MATE_MEMORY_WORKSPACE` to your
Workspace and `MY_MATE_MEMORY_TOKEN` to a configured Gateway identity bearer token.
The single-user standalone Gateway also accepts its configured
`MY_MATE_API_GATEWAY_API_KEY`. Keep real tokens in your local client environment;
authenticated templates contain a placeholder.

For a source checkout, `npm --prefix services/control-plane run memory:mcp`
starts the adapter with those environment variables. The discovered tools are
`memory_search`, `memory_get`, `memory_remember`, `memory_update`, `memory_forget`,
`memory_restore` and `memory_cleanup`. Tool schemas, including version and
idempotency-key requirements, are shared with the native conversation tools.
The HTTP discovery/call contract is documented in the [OpenAPI schema](openapi/control-plane.openapi.yaml).
Workspace membership, Memory write permission and user-private scope are enforced
on every request. Permanent purge is available only through the existing management
flow, outside these tools.

Automatic extraction persists encrypted jobs before the 15-second quiet window.
The Control Plane recovers pending jobs at startup and during its 60-second maintenance scan,
revalidates the original user's membership, and retries failures up to three attempts.
Forget requests cancel older implicit capture in the same conversation; disabling
Memory or background review invalidates pending capture across restarts. Terminal
jobs retain status without their payload for 90 days.
Background review processes at most four conversations concurrently. Memory diagnostics
show waiting, running, retrying and failed reviews. Saved memories use paginated
management lists with the total count, including collections larger than 500 records.

## Local candidates and publishing

`node scripts/prepare-source-candidate.mjs` snapshots maintained working source
into a separate clean worktree, including existing local changes. It preserves
the original branch and index and does not push or publish. Run candidate
checks and packaging from that worktree; do not relax the dirty-source gate.

After building, running the maintained acceptance commands, and hashing the
artifacts, run `npm run desktop:verify:publish` on Windows. This requires matching
source and acceptance evidence and valid Authenticode signatures on the installer
and packaged executable. Signing environment variables alone do not establish
a valid signature. Unsigned local builds are development candidates.

Desktop source contracts run on Windows, Linux and macOS in CI; this does not
establish signed installer or native write-isolation support on every platform.

### Local Codex in Desktop

On trusted-local Windows Desktop, sign in using the Codex CLI and select
**Local Codex** in the conversation model menu. Refresh the Local agents list
under **Provider & Skills** after signing in. Restart Desktop services after
installing or moving the CLI so that the service can find the executable.

Text turns use the native account's default model through an ephemeral
`codex exec` process in a temporary directory. The process reads its own login
and runs with a read-only sandbox and user configuration disabled. Shell,
plugin, MCP, and web-search tools are disabled. My Mate records the reply and
checkpoint in the conversation.
The first version displays the reply when the CLI completes. Use a configured
tool-capable model for files and workflows.

The Claude SDK can use a trusted installed CLI through the absolute path in
`MY_MATE_CLAUDE_CODE_EXECUTABLE`. An installed or apparently logged-in CLI still
needs a successful live task to verify its credentials and tool compatibility.

## Repository structure

```text
apps/desktop/             Electron shell and local service supervision
apps/studio/              Task, workspace and workflow interface
apps/cli/                 Gateway operator CLI
apps/mobile/              Experimental companion app
services/control-plane/   Conversation, orchestration, permissions and storage
services/api-gateway/     Client API boundary
services/runtime-worker/  Worker daemon and provider harnesses
packages/                 Shared execution and protocol contracts
plugins/                  Bundled capabilities
skills/                   Runtime skill packages
openapi/                  HTTP API schema
schemas/                  Versioned domain schemas
```

## Development and checks

```powershell
npm run setup:all
npm run check
npm test
```

Root checks cover Node compatibility, API contracts, documentation links, module
dependencies, source-size budgets and package checks. Deterministic tests and
live provider/Docker/Desktop checks report different guarantees. See
[CONTRIBUTING](CONTRIBUTING.md) for focused checks and local source candidates.

## Docker execution

Docker-backed execution requires a Linux engine and a built Worker image:

```powershell
npm run runtime-worker:image
npm run runtime-worker:verify-image
npm run runtime-worker:smoke
```

The default image version comes from the Worker package. Production deployments
use immutable image identities and the execution boundary in
[SECURITY](SECURITY.md). The [Worker README](services/runtime-worker/README.md)
and root runtime-worker commands cover image verification, SBOM and scanning.

## Web retrieval

Web tools distinguish search snippets, retrieved pages, unavailable sources and
missing fields. Page downloads have a 2 MiB response-body limit; `find` and
preview length apply after download. Evidence reuse preserves source/action
references and failure status. A completed workflow does not independently
verify every answer claim.

## Project references

Package READMEs describe each module's operation and limitations. API and record
shapes are defined by source, OpenAPI and schemas. The machine-readable internal
dependency graph is maintained under `scripts/`.

Technical notes under `docs/` are local-only and are excluded from Git and source
distribution. Public checkouts build and validate without that directory. Keep
run-specific reviews and evidence under ignored `output/` directories.

## License and contributions

Original My Mate code uses the [MIT License](LICENSE). Dependencies retain their
own licenses; see [third-party notices](THIRD_PARTY_NOTICES.md).
Contribute using [CONTRIBUTING](CONTRIBUTING.md) and report vulnerabilities through
[SECURITY](SECURITY.md).
