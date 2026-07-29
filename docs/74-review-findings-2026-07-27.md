# My Mate Repository Review — Issues & Optimization Backlog

> Compiled 2026-07-27 from a full-day review: static analysis, test runs,
> git history inspection, and live UI screenshots of the running Studio stack
> (Control Plane + Gateway + Studio from source, headless Chrome captures in
> `tmp/ux-shots/`). Every item includes evidence and a suggested direction.
> Ordered by priority within each section.

---

## A. Engineering / Process

### A1. Long uncommitted work windows (RECURRING RISK)
- **Evidence**: On 2026-07-27, 383 file changes (~10 days of work, docs/63–73,
  Desktop runtime provisioner, 10 Studio model layers) sat uncommitted. Only
  19 commits existed (07-05 → 07-17) before the cleanup.
- **Impact**: Single accident = catastrophic loss. Concurrent tooling (multiple
  agent sessions in the same working tree) already caused one rollback of
  uncommitted changes during a runtime restart.
- **Suggestion**: Commit per milestone the same day; consider a pre-commit or
  scheduled "dirty tree" check; avoid running two agent tools on the same
  checkout simultaneously.

### A2. Control Plane test suite was un-runnable as an aggregate — fixed, keep the pattern
- **Evidence**: `test/all.test.ts` ran every suite serially in one process
  (>6 min, hit process limits) and **omitted 8 newer test files** (e.g.
  `agent-orchestration`, `dag-state-contract`, `orchestration-policy`), so they
  never ran in the aggregate.
- **Fix applied**: `test/run-all.mjs` now runs each file in its own process
  (8-way concurrency, full suite ~70 s) and reruns the perf-sensitive
  `memory-m9.test.ts` serially. `all.test.ts` kept but excluded.
- **Suggestion**: Delete `all.test.ts` once the team confirms the new runner;
  add a CI check that every `test/*.test.ts` file is executed (the old
  aggregate silently skipped files).

### A3. Node-version-sensitive test invocations
- **Evidence**: `apps/desktop` used `node --test test`, which Node 22 treats as
  a module path (fails); fixed with an explicit `test/*.test.cjs` glob. The
  machine has at least three Node versions in play (22.12 Program Files, 24.15
  Kimi runtime, 20.20 nvm) — nested `npm run` fails when `ComSpec` is unset in
  Git Bash.
- **Suggestion**: Pin the expected Node version (`.nvmrc` + `engines`), avoid
  directory-form `node --test <dir>` anywhere else, and document the ComSpec
  requirement for Git Bash contributors.

### A4. Perf assertion is load-sensitive
- **Evidence**: `memory-m9.test.ts` asserts local p95 < 100 ms at 500 memories;
  it fails under parallel CPU contention (observed twice) and passes in
  isolation.
- **Suggestion**: Keep it in the serial lane (done) and consider measuring with
  a warmup + median-of-runs instead of a single p95 sample, or move it to a
  dedicated perf job so it never gates the default suite.

### A5. Repository hygiene drift
- **Evidence**: Root accumulated 32 debug logs/screenshots/tmp JSONs (archived
  to `tmp/root-clutter-20260727/`); `output/` and new runtime data dirs were
  not ignored (fixed in `.gitignore`); e2e residue files
  (`*-e2e-*.json`, `*-1785*.json`) polluted the tracked template seed dir.
- **Suggestion**: Keep the ignore rules; add a lint step or CI job that fails
  when untracked files match known artifact patterns.

### A6. OpenClaw retirement tail
- **Evidence**: docs/72 defines a 5-step removal. Status (recorded in the doc):
  step 1 done (new connections rejected), steps 2–3 partial
  (`services/execution-adapter` still present), steps 4–5 gated on telemetry.
  6 Control Plane source files still carry read-only compat references.
- **Suggestion**: Add the telemetry counter that gates step 4, define the
  observation window length, and schedule the schema-versioned migration for
  the final field removal. Do not force-remove earlier.

### A7. Documentation/process mismatch
- **Evidence**: docs/08 verification snapshot claims root `npm test` "did not
  finish within six minutes"; the underlying cause (aggregate design) was only
  fixed on 07-27. Verification snapshots age silently.
- **Suggestion**: Date-stamped verification snapshots should link to the exact
  commands and be refreshed or marked stale on every closure commit.

---

## B. UI / UX (verified against the running app — screenshots in tmp/ux-shots/)

### B1. Sidebar concept redundancy (confirmed visually)
- **Evidence**: Screenshot 02/03 — sidebar exposes `Mission Workspace`,
  `Missions`, `Sessions`, `Scheduled`, `Inbox`. "Mission Workspace" vs
  "Missions" boundary is unclear to a new user.
- **Contract conflict**: docs/36 Human Surface Contract says the default shell
  should revolve around Task / Decision / Result with progressive disclosure.
- **Suggestion**: Merge to `Tasks`, `Inbox`, `Library`, `Settings` as the
  default nav; keep the five-entry technical nav under Advanced.

### B2. Missions screen information overload when empty
- **Evidence**: Screenshot 03 — Inspector rail, Workspace Feed, Context Files
  all render large empty panels; empty-state area exceeds usable area.
- **Suggestion**: Collapse secondary rails until a mission is selected; show a
  single focused empty state with one primary action.

### B3. `Build` / `Operate` top tabs surface too early
- **Evidence**: Screenshots 07/08 — registry/DAG/operations tooling is one
  click from the default shell.
- **Suggestion**: Move behind Advanced per the progressive-disclosure contract.

### B4. No design-token system (technical debt, do NOT restyle blindly)
- **Evidence**: `apps/studio/src/styles.css` has ~1,680 hard-coded color
  usages (~240 distinct), only ~48 `var()` usages, **two parallel gray
  families** (Tailwind slate `#64748b…` and Untitled UI gray `#667085…`),
  zero `prefers-color-scheme` support.
- **Caution**: A token-extraction + auto-dark-theme attempt on 07-27 was
  reverted (commit `5d0f284`) because the auto-derived dark palette shipped
  with a "follow system" default and looked broken on a dark-mode OS. The
  extraction/verification scripts survive in `tmp/` (`extract-design-tokens.py`,
  `verify-design-tokens.py`, `verify-round2.py`) and prove resolved-color
  equality for the light theme.
- **Suggestion**: If retried: (1) extract tokens only — zero visual change,
  verified by the scripts; (2) build the dark palette by hand per screen with
  screenshot review; (3) default to Light, ship dark as explicit opt-in only.

### B5. Loading states are primitive
- **Evidence**: No skeleton/spinner styles; loading placeholders are literal
  `"..."` strings (e.g. sidebar Search button). Empty lists flash "No missions
  yet." while loading (false empty state).
- **Suggestion**: Token-based skeleton rows/cards for sidebar lists and Inbox;
  never assert "nothing here" while a load is in flight.

### B6. Accessibility gaps
- **Evidence**: Only ~5 `:focus-visible` rules across 6.9k lines of CSS
  (keyboard users lose focus position); ~166 aria/role attributes in a 21k-line
  `app.js`; several unlabeled textareas (human-input payload, intervention
  text, gate response).
- **Suggestion**: Global token-based `:focus-visible` outline; `role="alert"` /
  `role="status"` on the global error/notice banners; label the remaining
  inputs. (These were implemented in the reverted commit `40e6774` — the
  approach was sound and theme-independent; safe to cherry-pick the idea, not
  the commit.)

### B7. Feedback consistency
- **Evidence**: 390 `state.error`/`state.notice` usages; the new task-delete
  confirmation uses native `window.confirm` while a real modal system exists
  (Provider Connection setup).
- **Suggestion**: Route confirmations through the existing modal component;
  standardize notice/error presentation.

### B8. Mobile productization gaps (known, tracked)
- **Evidence**: `MOB-01` push notifications, `MOB-02` production login,
  `MOB-03` offline/degraded behavior are explicitly deferred in docs/19.
- **Suggestion**: Keep deferred; do not rebuild existing workspace identity.

---

## C. Verification & tooling worth keeping

- `services/control-plane/test/run-all.mjs` — parallel test runner (~70 s full suite).
- `tmp/ux-shot.mjs` / `tmp/ux-walkthrough.mjs` — headless-Chrome screenshot
  walkthrough of the running Studio (used for this review; 8 captures in
  `tmp/ux-shots/`). Recommended policy: **screenshot before and after any UI
  change** — no blind style edits.
- `tmp/verify-design-tokens.py` / `tmp/verify-round2.py` — resolved-color
  equivalence checkers for any future token extraction.

## D. Current baseline (2026-07-27)

- Branch `codex/data-03-registry-governance` == `main` == `5d0f284`, pushed to
  GitHub; working tree clean.
- `npm run check` green; `npm test` green — 652 tests, 0 failures
  (1 live-provider test skipped by design).
- Recent feature: archive-first permanent task delete
  (`DELETE /api/sessions/:sessionId`, Studio Delete button for archived tasks).
- Studio UX restyle commits were reverted; the light UI is the verified-good
  state (see screenshots).
