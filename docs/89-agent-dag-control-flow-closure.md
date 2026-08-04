# AgentDag Control Flow Closure

Date: 2026-08-04
Repository: `C:\project\my-mate`
Scope: canonical AgentDag entry, routing, intervention, recovery, and exit semantics
Incident reference: `sess_20260802T135648573Z_000_7sfolk`

## Outcome

AgentDag control flow is no longer defined by a specific Agent name or by the
Reviewer role alone. Reviewer remains a protocol adapter, but the graph decides
when work may enter a node, which branch is selected, where intervention occurs,
how recovery is bounded, and when execution exits.

The canonical control model is:

| Control stage | Canonical mechanism | Meaning |
| --- | --- | --- |
| Entry | `depends_on`, `join_policy`, `join_quorum` | Wait for the required predecessor set. |
| Evidence entry gate | `requires_upstream_evidence` | Reject an evidence-consuming node with no producer dependency. |
| Decision output | `output_contract`, `outcome_path` | Declare the structured value used to choose the next route. |
| Routing | explicit `edges`, `from_port`, `condition`, `priority` | Route any Agent or control node by durable output and route evidence. |
| Agent intervention | an Edge to another Agent node | Hand off resolution, revision, escalation, or specialist work. |
| Human intervention | an Edge to a `human_gate` node | Pause where a durable user decision or input is required. |
| Recovery | `retry_policy` and controlled loop nodes | Retry transient failures or create bounded revisions. |
| Exit | explicit `end`, a selected terminal branch, or no successor | Complete deterministically. |

Reviewer-specific automatic rework remains only as a compatibility fallback.
When an explicit Edge matches the Reviewer output, the explicit graph route
always wins.

## Incident Root Cause

The persisted AgentDag
`agent_dag_cf462c73-a224-44df-ace3-5ace57d7e57c` exposed multiple control-plane
inconsistencies.

1. `Release Approver` was declared as `kind=agent_task`, while its bound Agent
   role was `reviewer`.
2. Compilation treated it as a normal Agent task, while runtime treated it as a
   Reviewer. The node therefore had two semantic truth sources.
3. The node had `depends_on: []` and started before implementation and test
   work. Its durable input contained `upstream_nodes: []`.
4. The first model response was one fenced JSON object and included the
   node-specific `summary` field.
5. The strict Reviewer parser rejected the fence and requested a repair turn.
6. The repair prompt hard-coded the Reviewer fields and omitted `summary`.
7. The repaired response passed Reviewer parsing but failed the node output
   contract with `agent_contract_validation_failed` because `summary` was
   missing.
8. The graph only had `success` edges into `Tester`, so it could not route a
   rejected or blocked outcome to another Agent or a Human Gate.

The same persisted graph also started `Acceptance Review Agent` without
dependencies. That node correctly rejected the nonexistent delivery, but the
graph had no explicit intervention route for the rejection.

## Implemented Changes

### Canonical node semantics

`services/control-plane/src/orchestration-protocol.ts` and
`services/control-plane/src/agent-orchestration-store.ts` now derive the runtime
node kind from the resolved Agent binding. A Reviewer binding is persisted as a
Reviewer node rather than leaving `agent_task` in storage and changing meaning
only at runtime.

Any node can declare `requires_upstream_evidence=true`. Proposal compilation
fails with `agent_node_entry_evidence_missing` when such a node has no
dependency. Reviewer nodes receive this entry policy by default, but the policy
is not limited to Reviewers. It also applies to synthesis, approval, deployment,
audit, aggregation, or any other evidence-consuming Agent.

The normalized policy is persisted under
`node.metadata.entry_policy.requires_upstream_evidence`.

### Unified Reviewer wire contract

`services/control-plane/src/agent-reviewer-contract.ts` merges the fixed
Reviewer protocol fields with the node's declared output schema:

- `verdict`
- `criteria`
- `issues`
- `required_revisions`
- every node-specific declared property, such as `summary`

Prompt generation, repair, runtime validation, result persistence, and DAG
state projection now use the same effective schema. A response containing only
one JSON fenced block is accepted without a lossy repair turn.

### Generic outcome routing

`services/control-plane/src/agent-dag-runner.ts` can derive a source port from
any node's structured output. The lookup order is:

1. the node's configured `outcome_path`;
2. `outcome`;
3. `route`;
4. `decision`;
5. `verdict`;
6. lifecycle fallback such as `blocked`, `failure`, or `success`.

Only a value matching an outgoing Edge port is selected. The resulting route
decision is persisted through the existing AgentDag route evidence path.

`blocked` is now a first-class Edge outcome. A blocked node with a selected
Edge is marked with `metadata.block_routed=true` and does not freeze the DAG. A
blocked node without a selected route remains unresolved and waits for
intervention.

### Proposal protocol exposure

The `dag_propose` tool now exposes and maps:

- node `requires_upstream_evidence`;
- node `outcome_path`;
- top-level explicit `edges`.

The runtime argument whitelist originally omitted `edges` even though the tool
schema and mapper accepted it. This caused valid branching Proposals to fail
with a generic `invalid_arguments` error. The whitelist now includes `edges`.

The Main Agent planning prompt explicitly instructs the model to express
control flow as data rather than Agent naming conventions.

## Behavioral Contract

### Valid evidence consumer

```json
{
  "node_id": "release_decision",
  "kind": "agent_task",
  "agent_id": "release-agent",
  "depends_on": ["test"],
  "requires_upstream_evidence": true,
  "outcome_path": "decision",
  "output_contract": {
    "type": "object",
    "properties": {
      "decision": {
        "type": "string",
        "enum": ["publish", "revise", "escalate"]
      },
      "summary": { "type": "string" }
    },
    "required": ["decision", "summary"]
  }
}
```

The Agent role may be `worker`, `specialist`, or `reviewer`. Control behavior is
defined by the node contract and Edges.

### Explicit intervention routes

```json
[
  {
    "from_node_id": "release_decision",
    "from_port": "publish",
    "to_node_id": "deploy",
    "to_port": "input"
  },
  {
    "from_node_id": "release_decision",
    "from_port": "revise",
    "to_node_id": "implementation_fix",
    "to_port": "input"
  },
  {
    "from_node_id": "release_decision",
    "from_port": "escalate",
    "to_node_id": "release_human_gate",
    "to_port": "input"
  }
]
```

### Fail-closed rules

- An evidence-consuming root node is rejected before execution.
- An unrouted blocked node does not satisfy ordinary dependency joins.
- Explicit selected Edges override compatibility Reviewer rework.
- Controlled loop definitions remain bounded and cannot introduce unrestricted
  graph back-edges.
- Existing persisted DAGs are not silently rewritten.

## Files In The Focused Change

| File | Focused responsibility |
| --- | --- |
| `services/control-plane/src/agent-reviewer-contract.ts` | One effective Reviewer and node output schema. |
| `services/control-plane/src/agent-orchestration-store.ts` | Canonical node persistence and evidence-entry validation. |
| `services/control-plane/src/orchestration-protocol.ts` | Proposal compilation, binding-derived kind, and entry policy. |
| `services/control-plane/src/agent-dag-runner.ts` | Generic outcome routing, blocked route handling, and Reviewer compatibility behavior. |
| `services/control-plane/src/runtime/edge-condition.ts` | `blocked` lifecycle outcome support. |
| `services/control-plane/src/conversation-tools.ts` | Public Proposal control fields, Edge mapping, and argument validation. |
| `services/control-plane/src/conversation-provider.ts` | Main Agent instructions for explicit graph control. |
| `services/control-plane/test/agent-orchestration.test.ts` | Entry, routing, Reviewer contract, and Human Gate regression coverage. |

These files also contain unrelated uncommitted work from earlier batches. Review
the focused hunks and do not revert or stage files blindly.

## Verification

Completed on 2026-08-04:

```powershell
npm --prefix services/control-plane run check
node --import tsx --test test/agent-orchestration.test.ts test/conversation-provider.test.ts
node --import tsx --test test/agent-dag-controlled-loop.test.ts test/agent-dag-long-task-e2e.test.ts test/agent-dag-provider-block.test.ts test/edge-condition.test.ts
git diff --check
```

Results:

- TypeScript and generated-contract checks passed.
- Primary Control Plane suite: `70/70` passed.
- Controlled loop, long-task, Provider block, and Edge condition matrix:
  `22/22` passed.
- `git diff --check` passed. It emitted only the pre-existing line-ending
  warning for `services/control-plane/src/app.ts`.

The tests include:

- a normal blocked Agent routing by `outcome=escalate` to another Agent;
- the unselected sibling branch being skipped;
- a Human Gate pausing and durably resuming;
- a fenced Reviewer JSON object retaining `summary` without repair;
- compile-time rejection of an evidence-consuming root node;
- explicit `edges`, `outcome_path`, and entry policy surviving Proposal mapping;
- controlled loops retaining budget and human-escalation behavior.

The isolated staged candidate was then verified independently:

- `npm run check`: passed after the candidate-only dependency junctions were
  completed;
- `npm test`: passed;
- `npm run verification`: passed, covering 134 test files and 867 test cases;
- `npm --prefix apps/studio run check`: passed.

The first repository-check attempt stopped at `services/runtime-worker`
because its `node_modules` junction was missing from the detached candidate.
This was retained as an environment-setup failure. After adding only the
missing candidate junctions, the clean rerun passed without source changes.

## Compatibility And Existing Data

The failed Session and AgentDag remain unchanged as historical evidence. New
code prevents the same invalid structure from being confirmed, but it does not
silently convert a running or failed persisted graph.

Recovery choices for the old Session are:

1. generate a new Proposal with correct dependencies and explicit outcome
   routes; or
2. create a formal, reviewed DAG Patch that rebuilds dependencies and
   intervention branches.

Directly editing the persisted JSON is not an acceptable recovery path.

## Desktop Acceptance

The real Electron R5 control-flow E2E passed on 2026-08-04.

- Session: `sess_20260804T093722741Z_000_w0i0um`
- Proposal: `prop_20260804T093826473Z_000_u2wvp4`
- DAG: `agent_dag_f6c1c15c-497d-464d-852d-9caf046bb1ce`
- Exact topology: 7 nodes and 6 explicit Edges
- Selected route: `decision/escalate -> approval_gate/success ->
  specialist_decision/remediate -> remediation/success -> final_end`
- Skipped siblings: `fast_path` and `direct_end`
- Gate behavior: visibly paused, approved in Studio, and resumed without
  duplicating the first decision Agent run
- Final state: `completed`, with Studio showing `7 of 7 complete / Auto`

The complete sanitized evidence is under
`docs/evidence/agent-dag-control-flow-e2e-20260804/`. R4 remains failed
historical evidence; R5 is the accepted replacement.

## Desktop Restart Acceptance

The fresh Electron R6 restart-recovery scenario also passed on 2026-08-04.

- Session: `sess_20260804T114555495Z_000_it5cnl`
- Proposal: `prop_20260804T114749437Z_000_efq010`
- DAG: `agent_dag_c1df1589-51a9-440d-bcff-527fc66694f4`
- Gate: `agent_gate_77c78efe-1ad3-4a24-aa57-49182fd5f31b`
- Desktop was restarted while the Human Gate was waiting.
- After recovery, the Gate remained waiting, successors remained queued, and
  the first decision Agent still had exactly one model run.
- Studio approval resumed the DAG automatically through remediation and the
  explicit End node to `7/7 completed`.
- `r6-terminal-run-book.png` records the sanitized terminal Run book.
- `r6-first-preparing-conversation.png` preserves the first incomplete R6
  attempt and is explicitly not pass evidence.

Sanitized R6 evidence and hashes are recorded beside R5 under
`docs/evidence/agent-dag-control-flow-e2e-20260804/` and in
`docs/verification-evidence-index.json`.
