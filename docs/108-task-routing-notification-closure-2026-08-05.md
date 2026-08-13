# Task Routing and Notification Closure

Date: 2026-08-05  
Branch: `codex/data-03-registry-governance`  
Verified HEAD: `dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`  
Worktree: dirty; this report does not claim an isolated release commit

## Product Decision

The multi-role vote is final:

- Auto remains the internal default and is removed from the first-screen decision path.
- New Tasks lead with the goal and `Start conversation`.
- `Single agent` and a published Workflow are explicit, low-frequency overrides in Task options.
- Multi-Agent execution is never mandatory. Auto chooses direct, delegated, or durable DAG based on the Task.
- `/single`, `/auto`, `/workflow`, and `/workflow <name>` remain power-user controls.
- Unknown or ambiguous Workflow names fail visibly and do not mutate the route.
- Existing Agents use their configured default model; new/unbound Agents inherit. Model ranking remains out of scope.

The full five-role vote and acceptance criteria are in `docs/107-route-mode-design-vote-2026-08-05.md`.

## Implementation Closure

- Studio hides Auto from the primary composer and exposes Single/published Workflows under Task options.
- Route overrides persist and lock after Proposal confirmation or Run creation.
- Single agent is enforced in the Control Plane. `workflow_recommend`, `dag_propose`, and `delegate_task` are rejected with `single_agent_route_enforced`; the rejection test confirms no Proposal or AgentDag is created.
- Task state and one canonical Next action are shared across the header, Conversation, Guide, Decision Queue, and Outputs.
- Agent timelines expose real turns, tools, commands, files, outputs, waiting and failure state.
- Human Gate controls are available in Task context; Turn fencing prevents stale side effects from being committed.
- Desktop Change Set apply uses a stable idempotency key.
- Windows notifications cover Gate, authorization, completion and schedules with durable de-duplication and navigation targets.
- Orphaned, archived, or hidden Task Gate notifications are dismissed rather than linking to a missing Session.

## Desktop Evidence

Mouse-driven Electron verification confirmed:

- no Auto picker on a fresh Task;
- Single agent and published Workflow choices in Task options;
- `/workflow` opens the picker;
- explicit Single confirmation and Reset to automatic behavior;
- orphan Gate notifications disappear after a Control Plane restart.

Evidence and hashes: `docs/evidence/desktop-task-routing-notifications-20260805/`.

## Regression Result

- Focused Studio route/navigation/Next action: 14/14 passed.
- Focused Control Plane Agent orchestration, notification, fencing and Change Set matrix: 98/98 passed.
- Desktop check: 62/62 passed.
- Root `npm run check`: passed.
- Root `npm test`: passed.
- Root `npm run verification`: passed.
- Verification discovery: 188 test files, 1230 test cases.
- Report: `output/verification/verification-report.md`.

## Remaining Release Boundary

The functional batch is closed, but release packaging is not. The shared worktree contains modifications from several historical sessions, so a future release owner must still isolate owned hunks, create a clean commit, and rerun verification on the immutable HEAD.

Native Windows toast behavior has automated Desktop coverage and target normalization, but this batch did not produce a fresh live Provider Task that generated and clicked both a new Human Gate toast and a new Task-completed toast. That is the remaining manual Desktop acceptance scenario, not a code-level blocker for the route decision.
