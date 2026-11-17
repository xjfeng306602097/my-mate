# Contributing to My Mate

Start with the [source Desktop quick start](README.md#quick-start-windows-source-desktop).
Use Node.js 22.12.0 and npm 10. For work spanning all modules, run:

```powershell
npm run setup:all
npm run check
npm test
```

`setup` covers Desktop and its services; `setup:all` also installs Worker, CLI
and Mobile dependencies. Install each package with `npm ci`; the root package
is a command entry point rather than an npm workspace. Keep package manifests
and lockfiles aligned. Do not commit dependencies, build output, runtime data,
provider credentials or raw user conversations.

For a focused change, run the affected package's `check` and `test` commands.
For example, `npm --prefix apps/studio test` runs Studio tests. Control Plane
uses `npm --prefix services/control-plane test`; its runner isolates test files
and serializes performance-sensitive checks. Root checks also validate API
contracts, documentation links, module freshness and file-size budgets. Move
new functionality into a focused module when a size budget is reached.

Use a branch and a focused pull request. Describe the concrete problem, the
resulting behavior, the checks actually run and remaining limitations. Include
reproduction steps for bugs. For visual changes, use synthetic data in
screenshots. Keep public API/schema changes and supporting documentation in
the same change. Update the relevant package README, public API/schema or inline
contract when public behavior changes. Technical notes in `docs/` stay local:
the directory is ignored, excluded from source candidates and not required by
CI. Do not force-add those notes to Git. Put run-specific reviews, screenshots
and generated evidence under ignored `output/` directories.

Deterministic tests should run without private provider credentials. Live model,
Docker, browser and installer checks have separate requirements; report them
separately. A mocked test does not demonstrate live provider behavior. See
[the runtime README](services/control-plane/README.md) and
[Worker README](services/runtime-worker/README.md).

Before distributing source, run secret scanning against Git history and a
fresh checkout as described in [SECURITY](SECURITY.md). Include the root license
and third-party notices. Preserve upstream license files for any redistributed
components; do not copy local research checkouts into a release by default.
Run `npm run check:source` to reject private or local-only files before
committing; `.gitignore` does not protect files that are already tracked.

`npm run source:candidate` snapshots maintained working source, including
uncommitted changes, into a clean local `codex/source-candidate-*` worktree
under `output/source-candidates`. It preserves the original branch and index.
Inspect that candidate, install dependencies there, and bind validation to its
commit. This command neither pushes nor publishes a release. Include only
source and reviewed documentation in archives; generated evidence should be
reviewed for private data before being shared.

Contributions are made under the repository's [MIT License](LICENSE). Please
keep discussion respectful and report security issues privately using
[SECURITY](SECURITY.md).

## Headless smoke

`npm run smoke:headless` boots a real Control Plane and drives one `my-mate exec` turn against a scripted local mock model (no API keys, no Docker, no network). It checks project-instruction injection, search/glob/apply_patch/read tools, the PostToolUse hook and secret hygiene, then writes evidence to `output/headless-smoke/`. Run it after changes to the conversation loop, tools, hooks or the CLI.
