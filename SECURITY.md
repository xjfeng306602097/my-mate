# Security and data handling

My Mate is an Alpha developer preview. Security fixes target the current
maintained source; there is no separate support commitment for historical
snapshots. Use trusted projects and review requested capabilities.

## Reporting a vulnerability

Use [GitHub's private vulnerability reporting](https://github.com/xjfeng306602097/my-mate/security/advisories/new)
when it is enabled. If it is unavailable, open an issue asking for a private
contact without publishing exploit details, credentials or personal data. A
maintainer must enable private reporting in repository settings; this file
alone does not enable it. There is no guaranteed response time during Alpha.

Include the affected commit, platform, minimal reproduction, expected boundary
and observed impact. Use synthetic credentials and data. Do not attach a real
profile, database, browser cookies, workspace files or unredacted logs.

## Execution and service boundaries

Desktop manages local, single-user services on loopback and opts into a local
development identity. Do not expose that identity or Desktop ports as a public
service. Network deployments require configured Gateway identities and matching
internal authentication secrets. Configure matching `MY_MATE_INTERNAL_AUTH_SECRET`
values and Gateway memberships through `MY_MATE_API_GATEWAY_IDENTITIES_JSON`;
see the [Gateway README](services/api-gateway/README.md).

Command execution, plugins, Skills and MCP servers can act on approved data.
Linux/Docker execution uses a fixed Landlock helper requiring ABI 3 or newer,
with workspace/private-temporary writes, read-only runtime paths and inherited
restrictions for descendants. Missing support fails execution. Docker supplies
the process/mount boundary; the configured execution network policy supplies
the egress boundary. See the [execution package](packages/execution-runtime/README.md)
and [Worker README](services/runtime-worker/README.md).
Windows/macOS native processes do not have equivalent native sandbox coverage.
On Windows, Workspace commands, persistent shells (`workspace_shell_exec`) and
Skill scripts run in Docker Desktop containers. Native host processes started
through `spawnIsolated()` follow the execution profile: in production or any
profile other than `trusted-local` they fail closed with
`native_isolation_unavailable`; under `trusted-local` they run in a Windows Job
Object (kill-on-close process-tree termination, active-process, memory and CPU
caps, no breakaway, UI restrictions). A Job Object bounds resources and
lifetime only: it provides no filesystem or network isolation, and no
restricted or low-integrity token or AppContainer is applied. Native spawn sites routed through the Job Object wrapper: `git` (a trusted
client binary, also wrapped outside `trusted-local`) and MCP stdio servers
(fail closed outside `trusted-local`; Desktop-driver servers keep their own
supervisor). The Web document reader child (PDF/XLSX parsing) is also wrapped
on Windows (like `git`, also outside `trusted-local`): it exchanges one JSON
line each way over stdio because an IPC channel cannot cross the wrapper;
Linux/macOS keep the IPC child unchanged. Skill scripts run only in Docker.
`node-provisioner` is the Docker CLI client and is not wrapped. The hook
runner is owned separately.
The compiled helper is cached as a DLL, but each wrapped spawn still adds
about 0.5 s of PowerShell startup. Persistent shell containers use the same hardening
as per-command containers, are reused per conversation, Workspace and network
policy, expire after 15 idle minutes (2 hours maximum), and are removed on
startup recovery if orphaned.
An approval prompt does not provide operating-system isolation.
The native workspace boundary CI lane checks authorization and file guards on
Linux, Windows and macOS separately. macOS guarded writes are unsupported and
must fail without changing files; passing that lane does not certify a macOS
process sandbox or installer.
The Windows lane also runs coding transactions and Change Set delivery. The
Windows workspace writer compiles its fixed helper once per process and requires
a matching receipt after the handle-based write. An absent receipt is a failure.

## Local data and external providers

Conversations, tool results, traces and artifacts can contain workspace data.
Source runtime data defaults to `services/control-plane/data` unless redirected
with `MY_MATE_DATA_DIR`; packaged Desktop uses its user-data runtime directory.
Desktop also stores settings, credential vault material and browser profiles
under its user-data location. Protect and back up those directories.

Configured providers receive the prompts, history and tool evidence needed for
a task. Search engines and retrieved sites receive requests when their tools
are used. MCP servers, plugins and external tools have their own data handling
and permissions. Provider charges and retention depend on the chosen service.
Local storage does not imply that model requests stay on the machine.

## Checking source before release

The supported Alpha runtime dependency gate covers shared types, Worker,
Control Plane, Gateway, CLI, Studio and Desktop production dependencies. It
rejects high and critical advisories. Moderate advisories remain for `qs` in
the HTTP stack and KaTeX through Mermaid; these have not been waived as fixed.
Reassess them when upgrading those dependencies or changing their usage.

Mobile is experimental source and is excluded from Alpha binary distribution
and that runtime gate. Its current Expo/React Native dependency tree still has
high and critical advisories requiring a separately validated SDK upgrade.
Do not distribute a mobile build as an accepted Alpha release. Run
`npm audit --prefix apps/mobile --omit=dev` to inspect that tree separately.

Run the supported runtime audit with `npm audit --prefix <module> --omit=dev
--audit-level=high`. An audit is a point-in-time advisory check, not proof that
every vulnerable code path is reachable or that unknown vulnerabilities are
absent.

CI uses the pinned Gitleaks CLI and scans both reachable Git history and the
checked-out source. To reproduce locally with Gitleaks 8.30.1 installed:

```text
gitleaks git . --log-opts="--all" --redact --no-banner
git archive --format=tar --output=source.tar HEAD
```

Extract the archive into an empty directory and run `gitleaks dir` on that
directory. Remove the temporary archive after review. Check uncommitted files
separately before committing; `git archive HEAD` contains committed files only.
Rules and any reviewed synthetic-fixture exceptions are stored in the repo.
Do not suppress a real credential to make a check pass. Revoke exposed secrets
and assess historical copies before publication.

Run `npm run check:source` before committing or preparing a source candidate.
It rejects private key files, local credential vaults, databases, browser
authentication state and local `docs/` notes, including files force-added
despite `.gitignore`. This filename check complements Gitleaks; it does not
inspect credential values. The checked-in Android `debug.keystore` is the
public development signing identity, not a production signing key. Mobile
release signing still uses that development identity and is not accepted for
distribution.

Ignoring or deleting a file does not remove it from Git history. The local
`source:candidate` worktree retains its parent history. For a new public
repository that must exclude previous local notes, import a reviewed source
archive into a fresh repository rather than pushing the development history
or all local branches. Do not upload runtime data or raw evidence archives.

Secret scanning does not inspect screenshot pixels or prove the absence of
personal data. Review images, generated evidence and any release attachments
separately; runtime profiles and private configuration are excluded from source
distribution.

## Capability plugins

Plugins shipped in the repository `plugins/` directory (`builtin:<id>` entrypoints,
source `bundled`) are manifest-only and run inside the Control Plane process.
Every other plugin (data directory, `MY_MATE_PLUGIN_DIRS`) must additionally be
listed in `MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS` to load, and its entrypoint
always runs out-of-process:

- One child Node process per plugin, launched through `wrapNativeLaunch`
  (Windows Job Object; fails closed where native execution is disabled), with
  a scrubbed environment: only `PATH`, temp, locale/timezone variables and an
  explicit allowlist. Provider secrets and `MY_MATE_*` variables are not passed.
- When the Node runtime supports the permission model (`--permission` or
  `--experimental-permission`), the child gets `--allow-fs-read` for the plugin
  directory only and `--allow-fs-write` for `<data>/plugin-data/<plugin id>` only;
  child processes and workers are denied. If the runtime lacks the flag, launch
  is refused and the reason is audited. Node 22.12 provides
  `--experimental-permission`; this is a best-effort guardrail, not a hardened
  sandbox, so only trust plugins you would run as your user.
- Protocol: newline-delimited JSON-RPC over stdio (`initialize`, `invoke`,
  `shutdown`). Requests time out (default 30 s, the process is killed), messages
  are capped at 1 MiB (oversize kills the process), concurrency is capped per
  plugin, and calls for capabilities not granted by the manifest are refused.
  Plugins have no store access; the only host callback is `host.log`, and any
  other host method is denied.
- A crash marks the plugin degraded and restarts it on demand with exponential
  backoff; three crashes open the circuit and the plugin stays disabled until
  discovery reloads.
- `MY_MATE_PLUGIN_INPROCESS=1` loads third-party plugins in-process without
  isolation. It is a development aid, logged on use, and refused (the plugin
  fails to load) when `NODE_ENV=production`.
