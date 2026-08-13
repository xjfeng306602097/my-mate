# My Mate Studio / AgentDag Luna R30 Handoff

Date: 2026-08-08

Repository: `C:\project\my-mate`

Branch: `codex/data-03-registry-governance`

Current HEAD: `dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`

## 1. Current conclusion

The current dirty worktree has passed the functional regression and the real Electron Desktop E2E for the identified AgentDag, Provider, task-state, and Studio observability issues.

This is a validated dirty candidate, not yet a clean release baseline. No one should claim that `dd8d1b8` is a clean release commit until the mixed worktree is split into an auditable staged snapshot, tested in isolation, committed, and verified again on the new HEAD.

## 2. Changes already implemented

The latest continuation fixed three concrete Control Plane defects found by real Luna Desktop runs:

1. Structured Agent findings are no longer classified as blocked merely because narrative text contains phrases such as `cannot validate`. Structured `status`, `outcome`, `blocked`, `success`, and `ok` fields now control the result; narrative heuristics remain only for the legacy text envelope.
2. Strict AgentDag runtime state schemas now reserve `_control` and `nodes`, so persisted runtime node envelopes do not violate the business-state schema.
3. Planner source-only descriptors matching a `state_input` path are normalized as open field contracts instead of being incorrectly treated as object JSON schemas. Explicit JSON Schemas remain strict.

Regression coverage for all three fixes is in `services/control-plane/test/agent-orchestration.test.ts`.

Earlier changes in the same candidate also include stable Proposal topology parsing, Human Gate approval payloads, executable-Agent counting, per-Agent usage projection, Studio runbook usage, and the Luna Desktop E2E runner:

`apps/studio/scripts/desktop-luna-dag-e2e.mjs`

## 3. Real Desktop E2E baseline

R30 was executed through the Electron Desktop/CDP user path with `big-model-smart-agi / gpt-5.6-sol`.

```text
Session:  sess_20260807T215124306Z_000_mocfrs
Proposal: prop_20260807T215224806Z_000_lwrynm
DAG:      agent_dag_6bde9c21-afdf-4aec-be9d-d080e4dd9b82
Result:   passed
Nodes:    7/7 completed
Agents:   5 executable Agents (Human Gate and End excluded)
Tokens:   76,421 DAG tokens
```

R30 verified:

- Auto task creation and Proposal review in Studio.
- Explicit DAG topology preservation.
- Main Agent model provenance: `gpt-5.6-sol`.
- Research Agent model provenance: `gpt-5.6-sol`.
- Pinned Backend model provenance: `gpt-5.4`.
- Real Sub-Agent Conversation visibility.
- Human Gate waiting with successors queued.
- Studio approval automatically resuming the downstream DAG.
- Final truthful completion and per-Agent usage records.

Evidence directory:

`docs/evidence/desktop-luna-dag-e2e-20260808-r30/`

Evidence index:

`docs/verification-evidence-index.json`

R30 manifest SHA-256:

`fe15f2f438a499d5cba74b65152c7e97c4300e531b515460c0cd20b928a06831`

The manifest contains 18 artifact records. All artifact sizes and hashes were rechecked after adding `evidence.md`; the index hash matches the manifest hash.

## 4. Preserved failure evidence

Do not delete, overwrite, or relabel these runs as passes:

- R26: valid structured findings were falsely blocked by narrative heuristics.
- R27: runtime node state violated the strict schema.
- R28: Planner source descriptors were interpreted as object schemas.
- R29: Reviewer failed because `api.quya.org` temporarily returned DNS `ENOTFOUND`; the child turn exhausted its bounded resume attempts honestly. DNS recovered later, so this is external Provider fault evidence, not a product regression.

Failure evidence directories:

`docs/evidence/desktop-luna-dag-e2e-20260808-r26/`

`docs/evidence/desktop-luna-dag-e2e-20260808-r27/`

`docs/evidence/desktop-luna-dag-e2e-20260808-r28/`

`docs/evidence/desktop-luna-dag-e2e-20260808-r29/`

## 5. Regression results

All of the following passed after the fixes:

```text
npm --prefix apps/studio run check     PASS
npm --prefix services/control-plane test PASS
npm test                               PASS
npm run verification                   PASS
git diff --check                       PASS
```

Latest verification report:

`output/verification/verification-report.md`

```text
Commit:              dd8d1b8daca1eb68db1df3e4d08ce53e62d83337
Dirty worktree:      yes
Test files:          750
Test cases:          6488
Verification status: passed
```

The live-provider unit test remains an explicit opt-in skip; real Provider behavior is covered by R30.

## 6. Remaining release work

The functional target is complete. The remaining work is release hygiene and must be done without changing behavior:

1. Run `git status --short` and review every related diff. The worktree contains many historical changes from other sessions.
2. Use hunk-level staging to isolate only the AgentDag, Planner contract, Studio observability, E2E runner, tests, and R30 evidence/index changes belonging to this release.
3. Exclude `services/control-plane/data/**`, credentials, logs, caches, temporary directories, unrelated historical evidence, and unrelated feature work.
4. In an isolated candidate tree created from the staged snapshot, run Studio check, focused tests, `npm run check`, `npm test`, and `npm run verification`.
5. Create a boundary-clear commit only after the isolated candidate passes.
6. On the new clean HEAD, run `npm run verification` again and ensure the report says `dirty=false` and records that exact new SHA.

Do not stage a whole mixed file merely because it contains one required hunk. In particular, audit `apps/studio/src/app.js`, `services/control-plane/src/app.ts`, `services/control-plane/src/agent-dag-runner.ts`, and `docs/verification-evidence-index.json` by hunk.

## 7. Safety rules

- Never run `git reset --hard`, `git checkout --`, `git clean`, or batch rollback commands.
- Never modify, stage, or commit `services/control-plane/data/**`.
- Never write Provider keys, Desktop bridge tokens, or credentials into code, docs, logs, screenshots, or commits.
- Never delete or overwrite R26-R29 failure evidence.
- Do not use direct API writes to manufacture Desktop E2E state. Real Desktop validation must use Electron/CDP mouse and keyboard interaction.
- Preserve user changes from other sessions; ask only if an overlap makes hunk attribution impossible.

## 8. Direct handoff prompt

```text
Take over C:\project\my-mate and finish the release closure described in docs/111-studio-luna-r30-handoff-2026-08-08.md.

First read that document, then run:
git status --short
git branch --show-current
git rev-parse HEAD
git diff --check
git diff --cached --check

Current expected branch is codex/data-03-registry-governance and current HEAD is dd8d1b8daca1eb68db1df3e4d08ce53e62d83337. The worktree is intentionally dirty and contains many historical-session changes. Do not reset, checkout, clean, batch-revert, or touch services/control-plane/data/**.

Do not repeat the already completed functional fixes unless new evidence disproves them. R30 is a real Electron Desktop/CDP pass using big-model-smart-agi / gpt-5.6-sol: 7/7 DAG nodes completed, five executable Agents, Human Gate waiting and automatic resume, real Sub-Agent Conversation visibility, 76,421 DAG tokens. R26-R29 failures are preserved and must remain unchanged.

Your remaining task is release hygiene:
1. Audit the current diff by hunk and isolate only the AgentDag/Planner contract/Studio observability/Luna E2E/test/R30 evidence changes.
2. Exclude local data, credentials, logs, caches, temporary files, unrelated historical work, and failure evidence.
3. Build an isolated candidate from the staged snapshot.
4. Run Studio check, focused Control Plane tests, npm run check, npm test, and npm run verification in that candidate.
5. Create a clear commit only after all checks pass.
6. Run npm run verification again on the clean new HEAD and confirm dirty=false and the report SHA equals the new HEAD.

Never expose or persist Provider keys or Desktop tokens. If any test fails, preserve the failure evidence, classify it as regression/external/environmental, and fix only after attribution.
```
