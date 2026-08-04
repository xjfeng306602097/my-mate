# AgentDag Generic Control-Flow Desktop E2E R6

## Result

R6 passed on a new Session after a real Electron Desktop flow and a Desktop
restart during Human Gate waiting.

- Session: `sess_20260804T114555495Z_000_it5cnl`
- Proposal: `prop_20260804T114749437Z_000_efq010`
- DAG: `agent_dag_c1df1589-51a9-440d-bcff-527fc66694f4`
- Gate: `agent_gate_77c78efe-1ad3-4a24-aa57-49182fd5f31b`
- Terminal status: `completed`
- Proposal topology: exactly 7 nodes and 6 explicit Edges

## Exact Topology

```text
decision/fast_path -> fast_path/input
decision/escalate -> approval_gate/input
approval_gate/success -> specialist_decision/input
specialist_decision/direct -> direct_end/input
specialist_decision/remediate -> remediation/input
remediation/success -> final_end/input
```

The Proposal used the exact `fast_path` and `direct` ports requested by the
acceptance scenario, and the remediation output contract included
`remediation_summary`.

## Observed Execution

| Node | Status | Model runs | Result |
| --- | --- | ---: | --- |
| `decision` | `completed` | 1 | Selected `escalate`. |
| `fast_path` | `skipped` | 0 | Unselected `fast_path` sibling. |
| `approval_gate` | `completed` | 0 | Entered blocked waiting state, then approved in Studio. |
| `specialist_decision` | `completed` | 1 | Selected `remediate`. |
| `direct_end` | `skipped` | 0 | Unselected `direct` sibling. |
| `remediation` | `completed` | 1 | Bounded remediation completed once. |
| `final_end` | `completed` | 0 | Explicit End completed. |

## Restart Recovery

During Gate waiting, Desktop was restarted. After reconnection, the durable
state remained `waiting_human`; the Gate remained blocked, all successors
remained queued, and the already completed `decision` node still had exactly
one model run. Approval was then performed in Studio without sending a new
conversation message. The DAG resumed automatically and reached the final End.

The route evidence sequence was:

| Sequence | Source | Port | Result |
| ---: | --- | --- | --- |
| 6 | `decision` | `escalate` | selected `approval_gate` |
| 11 | `approval_gate` | `blocked` | no matching edge, remained waiting |
| 14 | `approval_gate` | `success` | selected `specialist_decision` |
| 20 | `specialist_decision` | `remediate` | selected `remediation` |
| 27 | `remediation` | `success` | selected `final_end` |
| 32 | run | - | completed |

## Evidence Files

- `r6-proposal-review-ready.png`
- `r6-human-gate-waiting.png`
- `r6-recovered-waiting.png`
- `r6-gate-approved-auto-run.png`
- `r6-terminal-run-book.png`
- `r6-evidence.json`

The earlier `r6-first-preparing-conversation.png` is retained and indexed as
the first incomplete-attempt failure evidence. It is explicitly not part of
the R6 pass evidence and is not used to claim success.

## Evidence Integrity

The JSON manifest and screenshots are derived from the durable Session, DAG,
Gate, and AgentRun records. No persisted runtime data was edited. SHA-256 and
size entries for this scenario are recorded in
`docs/verification-evidence-index.json`.
