# Account Handoff: AgentDag Generic Control Flow

Date: 2026-08-04
Repository: `C:\project\my-mate`
Branch: `codex/data-03-registry-governance`
Base HEAD: `822df47b2e9784cd32e58b35c35640ac1608bf82`
Status: focused Control Plane implementation, regression, Electron R5, and
fresh-session Electron R6 restart recovery complete; isolated staged-candidate
verification passed; boundary commit and post-commit verification remain open

> Update: R6 passed on Session `sess_20260804T114555495Z_000_it5cnl`, including
> Gate waiting, Desktop restart recovery, approval without a new conversation
> message, automatic continuation, and `7/7 completed`. Any later statement in
> this historical handoff saying R6 was incomplete is superseded by
> `docs/93-agent-dag-final-closure-tracker-2026-08-04.md`.
>
> The isolated candidate also passed repository `check`, `test`,
> `verification` (134 files, 867 cases), and the explicit Studio check. Its
> first `check` attempt exposed a missing candidate `node_modules` junction;
> that environment failure is retained, and the clean rerun passed.

## Purpose

This document is the entry point for another ChatGPT account continuing the
AgentDag control-flow closure. Read
`docs/89-agent-dag-control-flow-closure.md` first for the complete technical
contract and incident analysis.

The key product decision is:

> DAG control flow belongs to node entry policies, structured outcomes, Edges,
> controlled recovery, Human Gates, and explicit exits. It must not be inferred
> from a specific Agent name or from the Reviewer role alone.

## Critical Worktree Rules

1. The worktree contains a large set of intentional changes from several prior
   sessions. Do not run `git reset --hard`, `git checkout --`, `git clean`, or
   any bulk revert.
2. Do not overwrite changes in files touched by other sessions. Read the full
   diff and preserve overlapping work.
3. The focused AgentDag changes are interleaved with Provider, Workspace,
   long-task, and Studio work. Do not stage entire files without review.
4. Runtime data under `services/control-plane/data/` is local evidence. Do not
   stage it or edit persisted DAG JSON as a migration technique.
5. Do not place Provider keys, Desktop bridge tokens, or credentials in code,
   documentation, logs, screenshots, or commit messages.
6. Do not report the old failed Session as repaired. The implementation fixes
   future compilation and routing; the old immutable DAG remains failed.

## Incident Being Closed

Parent Session:

`sess_20260802T135648573Z_000_7sfolk`

Compiled AgentDag:

`agent_dag_cf462c73-a224-44df-ace3-5ace57d7e57c`

Failed node:

- name: `Release Approver`
- persisted kind: `agent_task`
- bound role: `reviewer`
- dependencies: none
- durable upstream evidence: `upstream_nodes: []`
- failure: `agent_contract_validation_failed`
- message: required output property `summary` was missing

The first response was a fenced JSON object containing `summary`. The old
parser rejected the fence, then the hard-coded repair prompt omitted `summary`.
The repaired response therefore failed the node-specific schema.

This was a graph control bug, not a model-quality failure and not merely a
Reviewer parsing bug. The node should never have entered before its evidence
producers, and its rejected outcome needed an explicit route.

## Completed Focused Implementation

### Entry control

- `requires_upstream_evidence` is available to any Agent node.
- Compilation rejects an evidence consumer with no dependencies using
  `agent_node_entry_evidence_missing`.
- Reviewer bindings default to this entry requirement.
- The normalized requirement is persisted in `metadata.entry_policy`.

### Canonical semantics

- The resolved Agent binding defines the persisted runtime kind.
- A Reviewer Agent can no longer remain `agent_task` at compile time and become
  a Reviewer only inside the runner.

### Generic routing

- Any Agent output can select an Edge through configured `outcome_path` or the
  conventional `outcome`, `route`, `decision`, and `verdict` fields.
- `blocked` is a first-class route outcome.
- A blocked node with a selected Edge continues the DAG.
- A blocked node without a selected Edge remains waiting for intervention.
- Explicit graph routing overrides the legacy Reviewer auto-rework fallback.

### Proposal protocol

- `dag_propose` exposes node `requires_upstream_evidence`.
- `dag_propose` exposes node `outcome_path`.
- `dag_propose` exposes top-level explicit `edges`.
- The runtime top-level argument validator now accepts `edges`; previously it
  contradicted the public tool schema and rejected valid branching Proposals.

### Reviewer adapter

- `agent-reviewer-contract.ts` merges Reviewer protocol fields with the node's
  declared output contract.
- One fenced JSON object is accepted.
- Repair prompts are generated from the effective schema and retain custom
  fields such as `summary`.

## Focused Files

- `services/control-plane/src/agent-reviewer-contract.ts` - new and currently
  untracked.
- `services/control-plane/src/agent-orchestration-store.ts`
- `services/control-plane/src/orchestration-protocol.ts`
- `services/control-plane/src/agent-dag-runner.ts`
- `services/control-plane/src/runtime/edge-condition.ts`
- `services/control-plane/src/conversation-tools.ts`
- `services/control-plane/src/conversation-provider.ts`
- `services/control-plane/test/agent-orchestration.test.ts`
- `docs/89-agent-dag-control-flow-closure.md`
- `docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md`

Do not assume every diff hunk in these files belongs to this focused change.
Several files already contained extensive prior work before this closure.

## Verification Already Completed

```powershell
npm --prefix services/control-plane run check
node --import tsx --test test/agent-orchestration.test.ts test/conversation-provider.test.ts
node --import tsx --test test/agent-dag-controlled-loop.test.ts test/agent-dag-long-task-e2e.test.ts test/agent-dag-provider-block.test.ts test/edge-condition.test.ts
git diff --check
```

Observed results:

- Control Plane check: passed.
- Primary suite: `70/70` passed.
- Related matrix: `22/22` passed.
- Diff whitespace check: passed, with only the existing `app.ts` line-ending
  warning.

Important regression cases:

- `Any blocked Agent can route through an explicit outcome port instead of freezing the DAG`
- `Proposal compilation rejects any evidence-consuming root node before execution`
- `Reviewer accepts one fenced JSON object without losing node-specific contract fields`
- `Agent DAG Human Gate pauses without invoking a model and resumes from a durable decision`

## Work Still Open

The ordered merge, regression, Desktop R6, and release plan is maintained in
`docs/91-agent-dag-post-closure-next-steps-2026-08-04.md`.

The historical execution breakpoint and ready-to-paste receiving prompts are
in `docs/92-agent-dag-final-closure-handoff-2026-08-04.md`. The first Desktop
R6 attempt stopped before a valid Session and remains indexed as incomplete
failure evidence. A fresh-session replacement R6 passed and is the accepted
R6 evidence set.

### Completed: focused diff review

The final Human Gate routing fix received an independent focused review. The
waiting, approval-resume, and explicit blocked-route paths passed their focused
tests and no additional source change was requested. The new untracked
`agent-reviewer-contract.ts` must still be included in any deliberate future
commit.

### Completed: real Electron control-flow E2E

R5 passed the mouse-driven Desktop scenario on 2026-08-04. It proved explicit
decision routing, a skipped sibling, a visible Human Gate pause, Studio approval,
automatic continuation without a duplicate decision turn, specialist
remediation routing, and completion through an explicit End node.

Evidence is retained under
`docs/evidence/agent-dag-control-flow-e2e-20260804/`, including Proposal review,
Gate waiting, terminal timeline screenshots, and structured JSON. R4 remains
failed historical evidence for the premature-skip defect; R5 is the passing
replacement.

### Closed: old Session recovery decision

The old AgentDag remains immutable failed historical evidence. R5 is the
replacement acceptance run. Do not mutate the old JSON; any future replay must
create a new Proposal or use the formal DAG Patch path.

### Remaining: commit and new-HEAD verification

The E2E, isolated candidate regression, and status-document updates are
complete. The remaining release steps are:

1. review generated runtime data and keep it out of source staging;
2. review the updated status baseline documents and evidence index;
3. stage only deliberate source, tests, documentation, and sanitized evidence;
4. create the reviewed boundary-scoped commit;
5. rerun repository verification on the new HEAD;
6. update the verification report so it points at that immutable HEAD.

## Acceptance Boundaries

Do not replace the generic model with any of these shortcuts:

- `role=reviewer` as the only way to make a decision;
- Agent-name checks such as matching `Approver`, `Reviewer`, or `Tester`;
- unrestricted cyclic Edges or AutoGen-style free loops;
- silent repair of a persisted historical graph;
- treating any `blocked` node as completed;
- letting a blocked node satisfy an ordinary dependency join without an
  explicit selected route;
- hard-coded repair prompts that differ from the actual output schema.

## Recommended Receiving Sequence

1. Read `docs/89-agent-dag-control-flow-closure.md`.
2. Run `git status --short` and preserve the dirty worktree.
3. Inspect the focused files and the new untracked contract helper.
4. Rerun the two completed Control Plane command groups.
5. Review the completed R5 Electron E2E evidence.
6. Decide whether the old Session receives a replacement Proposal or remains
   immutable historical failure evidence.
7. Update status and verification documentation.
8. Review, stage, commit, and rerun the clean baseline.

## Ready-to-Paste ChatGPT Handoff Prompt

```text
Continue the AgentDag generic control-flow closure in C:\project\my-mate.

Start by reading:
1. docs/89-agent-dag-control-flow-closure.md
2. docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md

The worktree is intentionally dirty and contains changes from multiple prior
sessions. Do not reset, clean, restore, or overwrite unrelated changes. Do not
stage complete files without reviewing their hunks.

The focused Control Plane implementation and R5 Desktop E2E are complete and currently pass:
- npm --prefix services/control-plane run check
- 70/70 primary Agent orchestration and Provider tests
- 22/22 controlled-loop, long-task, Provider-block, and Edge-condition tests

The architectural rule is that DAG control flow belongs to entry policy,
structured outcomes, explicit Edges, controlled recovery, Human Gates, and End
nodes. It must not depend on a specific Agent name or Reviewer role. Reviewer is
only a protocol adapter and compatibility fallback.

The real mouse-driven R5 Electron E2E has passed. Review its screenshots and
structured evidence under
docs/evidence/agent-dag-control-flow-e2e-20260804 before staging.

The historical Session sess_20260802T135648573Z_000_7sfolk and AgentDag
agent_dag_cf462c73-a224-44df-ace3-5ace57d7e57c remain failed evidence. Do not
edit their JSON directly. A replacement Proposal or formal DAG Patch requires a
deliberate decision.

Status documents are updated. Review generated runtime data, keep it unstaged,
create a deliberate commit, and rerun verification on the clean commit.
```
