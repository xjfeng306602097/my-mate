# AgentDag Generic Control-Flow Desktop E2E R5

## Result

R5 passed the requested real Desktop control-flow acceptance after the latest
Human Gate routing fix.

- Session: `sess_20260804T093722741Z_000_w0i0um`
- Proposal: `prop_20260804T093826473Z_000_u2wvp4`
- DAG: `agent_dag_f6c1c15c-497d-464d-852d-9caf046bb1ce`
- Terminal status: `completed`
- Proposal topology: exactly 7 nodes and 6 explicit Edges
- Workspace mutations: none; this was a read-only orchestration test

## Observed Execution

| Node | Status | Model runs | Observed result |
| --- | --- | ---: | --- |
| `decision` | `completed` | 1 | Selected `escalate`. |
| `fast_path` | `skipped` | 0 | Unselected `continue` sibling. |
| `approval_gate` | `completed` | 0 | Visibly paused, then approved in Studio. |
| `specialist_decision` | `completed` | 1 | Selected `remediate`. |
| `remediation` | `completed` | 1 | Bounded remediation completed once. |
| `direct_end` | `skipped` | 0 | Unselected `finish` sibling. |
| `final_end` | `completed` | 0 | Explicit End completed. |

The Gate first emitted `blocked` with no matching Edge. Its successor remained
queued instead of being skipped. After Studio approval, the same Gate emitted
`success`, selected `specialist_decision`, and the DAG continued automatically
without another conversation message or a duplicate `decision` run.

## Acceptance

- Exact Proposal topology and explicit node IDs: passed.
- Both configured `outcome_path=decision` fields: passed.
- Evidence-entry policy on all three downstream evidence consumers: passed.
- No inferred `role_*` nodes: passed.
- Human Gate visible pause and Studio approval: passed.
- Automatic continuation after approval: passed.
- Selected branches and skipped siblings: passed.
- Explicit terminal End and terminal DAG completion: passed.
- Studio run book, child activity, structured outputs, and `7 of 7 complete`:
  passed.

## Regression Checks

- Control Plane TypeScript and generated-contract check: passed.
- Agent orchestration and Provider tests: `70/70` passed.
- Controlled-loop, long-task, Provider-block, and Edge-condition matrix:
  `22/22` passed.
- Studio syntax and interaction smoke checks: passed.
- Focused `git diff --check`: passed.

## Evidence Files

- `r5-proposal-review-ready.png`
- `r5-human-gate-waiting.png`
- `r5-terminal-timeline.jpg`
- `r5-evidence.json`

R4 remains immutable failed-acceptance evidence for the premature downstream
skip. R5 is the passing replacement run.
