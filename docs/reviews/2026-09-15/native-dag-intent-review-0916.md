# Native DAG Intent Review - 2026-09-16

## Scope

Read-only diagnosis of native session `sess_20260916T050052017Z_000_vss1yh`.

- Isolated profile: `tmp/desktop-harness-acceptance/profile-final-0916-v6`.
- v8 application source/runtime SHA-256: `9402F5974F7C0AC40DA15DE1C79807E01DC0483517D447F28EFED9E8B6C1789E`.
- Fixture: deterministic loopback Provider on port `26475`; this is not a real model evaluation.

The UI created and bound the Task to `project-a`. The turn then completed without a Proposal or Agent DAG. The persisted session has `mode: direct`, `requires_dag: false`, and the Provider evidence lists only `workspace_*` tools. The fixture was selected and received the request, but it emits `dag_propose` only when the request both contains the acceptance marker and advertises `dag_propose`; its empty plan telemetry therefore attributes the result to the tool projection, not fixture parsing.

## Causal Path

`services/control-plane/src/orchestration-policy.ts:82-165` does not recognize the request's semantic structure: “two independent branches”, a later synthesis, a reviewable proposal, and wait-for-confirmation. Its parallel cue at `:112` accepts explicit `parallel`, `fan-out`, or `concurrent`; its review cue at `:133` accepts `review`, but not `reviewable` or a confirmation boundary. The remaining research signal does not reach the durable-DAG threshold in `recommendedShape` at `:167-176`.

The direct decision suppresses the required planner path in `services/control-plane/src/app.ts:8101-8120`: `providerDagProposalRequired` remains false, so neither `dag_propose` nor `requiredToolName` is passed to the Provider. `services/control-plane/src/conversation-capability-projection.ts:149-185` then interprets the word “workspace” on the direct path as `workspace_change`, narrowing the projected tools. The provider loop correctly serializes projected tools and enforces a required tool when one exists (`services/control-plane/src/conversation-provider.ts:3894-3904`, `:3940-3952`, `:4040-4044`); it never received that requirement here.

## Recommended Product Work

Improve intent handling as a structured topology decision rather than an open-ended keyword list. Detect an explicit fan-out and join contract when the request names distinct independent branches and a dependency such as synthesize, compare, reconcile, or consolidate; detect a reviewable proposal plus explicit confirmation as a human gate. Preserve explicit negations as an override. A resulting durable-DAG decision must be observable before model invocation: `requires_dag`, projected `dag_propose`, and `requiredToolName` should agree.

Do not introduce production behavior keyed to `ACCEPTANCE_PLAN_*`; it is fixture-only evidence.

## Negative And Ambiguous Cases

- “Compare two approaches and summarize” with no independent execution request remains direct.
- “Run multiple agents in parallel” without a durable proposal, join, review, or confirmation can remain temporary delegation.
- “Do not create a DAG/workflow” remains direct even when it mentions branches or review.
- “Draft a reviewable proposal” without a requested run should create a proposal but not start a DAG.

## Exit Criteria

1. Policy tests cover this natural-language form and the negative cases above.
2. The policy decision is durable DAG; the capability projection contains `dag_propose`; the Provider request requires it.
3. Native UI acceptance with the deterministic fixture records one proposal, confirmation through the UI, expected topology, reviewer rework, and exactly one terminal event.
4. Driver assertions use the Studio `/api` proxy. Direct Control Plane port `26472` returning `401` remains an expected authorization boundary.

## Driver Fix

`tmp/desktop-harness-acceptance/final-0916/natural-language-dag-e2e.mjs` now routes every GET assertion to the existing Studio proxy (`26474/api/...`) instead of Control Plane (`26472`). This preserves normal request authorization without extracting credentials or weakening the Control Plane boundary. The driver was not run as part of this diagnosis.
