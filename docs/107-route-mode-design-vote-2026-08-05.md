# Task Route Mode Design Vote

Date: 2026-08-05  
Scope: Studio Task entry, automatic orchestration, Single agent execution, and Published Workflow selection.

This is a design and product audit. It intentionally does not change source code, runtime data, provider credentials, or Desktop evidence.

## Executive Decision

Keep `Auto` as the internal default, but remove it as a required first-screen decision. The first interaction should be the user's goal and `Start conversation`. Route controls belong in a compact `Task options` disclosure and in explicit slash commands for experienced users.

Keep two explicit overrides:

- `Single agent`: keep the Task with the Main Agent and do not create a child AgentDag as part of route selection.
- A published `Workflow`: run the selected immutable version after normal validation, permissions, budget checks, and Human Gates.

Do not force multi-agent execution. Delegation is an orchestration decision made by Auto, or an explicit property of a selected Workflow. A user asking for one capable agent should not be made to understand DAGs, node IDs, or model assignments.

## Evidence Reviewed

Current implementation and tests:

- `apps/studio/src/task-execution-route-model.js`: canonical modes are `auto`, `direct`, and `template`; persisted route preference, selected published template, lock state, labels, and slash-command parsing are modeled here.
- `apps/studio/src/app.js:11921`: route changes persist through `/api/sessions/{session}/execution-route`; the UI renders `Single agent`, published Workflows, and `Reset to automatic` only when an override exists.
- `apps/studio/src/app.js:11966`: route choices are inside Task options rather than the primary composer.
- `apps/studio/src/app.js:12017`: `/single`, `/auto`, and `/workflow` are parsed before a normal conversation turn; unknown or ambiguous workflow names produce an explicit error.
- `apps/studio/test/task-execution-route-model.test.mjs`: defaults, explicit overrides, version projection, lock behavior, and command aliases are covered.
- `apps/studio/test/task-primary-path-simplification.test.mjs`: verifies that the primary task path does not expose a competing route picker.
- `docs/104-task-routing-and-notification-user-guide-2026-08-05.md`: user-facing route and model-inheritance rules.
- `docs/105-task-orchestration-and-notification-architecture-2026-08-05.md`: route resolution and canonical Task projection.
- `docs/98-studio-product-review-and-next-priorities-2026-08-05.md`: prior product review and release gaps.

Competitor lessons used for this review:

- Codex and Kimi-style experiences lead with the goal and expose planning, delegation, and evidence as progress. They do not require users to author a graph before work starts.
- Hermes-style agent setups make reusable agent capabilities explicit, but the task surface can still inherit those defaults without asking the user to choose a model for every turn.
- n8n and Airflow make a named, reusable workflow explicit and inspectable. That pattern is appropriate for a published Workflow override, not for every conversational Task.

## Vote

Scores are 1 (reject) to 5 (strongly support). The decision column is the release recommendation, not a claim that every implementation detail is complete.

| Question | Product/PM | UX | Backend | Frontend | Tester | Decision |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Hide Auto from the first screen | 5 | 5 | 5 | 5 | 5 | Keep; P0 |
| Keep Single agent as an explicit override | 5 | 5 | 5 | 5 | 5 | Keep; P0 |
| Keep published Workflow as an explicit override | 5 | 4 | 5 | 4 | 5 | Keep; P0 |
| Force a multi-agent mode for normal Tasks | 1 | 1 | 1 | 1 | 1 | Remove |
| Expose provider/model selection in the main composer | 1 | 1 | 2 | 1 | 1 | Remove from primary path; retain in options/settings |
| Support `/single`, `/auto`, `/workflow` | 4 | 4 | 5 | 5 | 5 | Keep; P1 |
| Silently fall back when a named Workflow is unknown/ambiguous | 1 | 1 | 1 | 1 | 1 | Prohibit |
| Allow route changes after proposal confirmation/run start | 1 | 1 | 1 | 1 | 1 | Prohibit; lock and require a new plan |
| Automatically create a new DAG for every conversation turn | 1 | 1 | 1 | 1 | 1 | Prohibit |
| Add a user-facing model quality/cost ranking system | 2 | 1 | 2 | 1 | 2 | Defer; use configured defaults and `inherit` |

The unanimous result is: conversation-first default plus low-frequency explicit overrides gives the best balance of approachability and control.

## Route Semantics

The route preference is a user intent, not the final runtime shape:

```text
auto     -> policy resolves direct, delegated, or durable_dag
direct   -> Main Agent only; no child DAG created by route resolution
template -> selected published Workflow version, then normal validation
```

Auto should use the smallest path that satisfies the mission:

- Simple, bounded work: direct Main Agent execution.
- Multiple independent responsibilities: delegated Agents.
- Long-running, parallel, resumable, approval-heavy, or explicitly reusable work: durable DAG.

The policy must not create a new DAG merely because the conversation received another message. A DAG is created only when the current route decision requires durable orchestration or a published Workflow is selected.

`Single agent` is a route constraint, not a promise that the Main Agent can complete an impossible task. If the direct route cannot satisfy a required capability, the Task must become `Needs clarification` or `Blocked` with a concrete explanation. It must not silently spawn child Agents and must not silently change to Auto.

Published Workflows are immutable execution inputs. Selecting one pins its `template_id` and version for the Task. Draft editing and version creation remain Build concerns; they are not mixed into the Task route picker.

## Model and Agent Inheritance

No model-ranking or cross-provider optimizer is required for this product decision.

- Existing Agent: use its configured default model.
- New Agent generated by Auto: use `inherit`, resolved from the parent/Main Agent according to the existing runtime policy.
- Explicit user override: allow it only in Task options or Agent configuration, and persist the selected connection/model with the route preference.
- Published Workflow binding: use the model specified by each existing Agent binding; an unbound/new Agent follows `inherit`.

The UI should explain the effective binding only after expansion (for example, `Inherited from Main Agent`), not ask users to select a provider before they have stated a goal.

## Keep, Remove, Defer

### Keep

- Conversation-first goal input and one primary `Start conversation` action.
- Auto as the default backend policy.
- Single agent and Published Workflow explicit overrides.
- `/single`, `/auto`, `/workflow`, and `/workflow <name>` for power users.
- Explicit ambiguity/not-found errors for Workflow commands.
- Route lock after proposal confirmation or run start.
- Canonical Task status and one Next action across Conversation, Guide, Activity, and Outputs.
- Agent/DAG observability, Human Gate controls, and Windows notifications as execution surfaces.

### Remove from the primary path

- A visible Auto/Direct/DAG radio group on the new Task page.
- Mandatory provider, model, Agent, Skill, Memory, or DAG-node selection before the first conversation turn.
- A forced multi-agent checkbox or a requirement to define subagents for ordinary Tasks.
- Duplicate `Generate DAG`, `Plan Task`, and `Start` buttons that represent the same transition.
- Silent route fallback when a Workflow query has zero or multiple matches.

### Defer or keep Advanced-only

- Provider/model quality and cost ranking.
- Per-node model overrides and raw route JSON.
- Dynamic DAG topology editing from the Task page.
- Runtime route mutation after a run has started.

## Acceptance Criteria

### P0: Product behavior

1. A fresh Desktop Task shows goal input and `Start conversation`; no Auto picker or DAG terminology is required.
2. Opening `Task options` exposes `Single agent` and published Workflows. `Reset to automatic` appears only after an explicit override.
3. `/single`, `/auto`, `/workflow`, and an exact `/workflow <name>` select the expected route. `/workflow` alone opens the picker.
4. Unknown or ambiguous Workflow commands leave the route unchanged and show a repair message.
5. Once a Proposal is confirmed or a Run exists, route controls are visibly locked and the backend rejects mutation.
6. Direct mode produces no child AgentDag as a result of route resolution. An unsatisfied capability becomes a user-visible clarification/block state.
7. Auto chooses the smallest valid shape and records the decision reason, effective mode, and selected Agent/Workflow bindings in canonical runtime facts.
8. Selecting a published Workflow pins an immutable `template_id` and version; execution still enforces validation, permissions, budget, and Human Gate rules.

### P1: Clarity and observability

1. The Task header displays the effective route (`Single agent`, Workflow name/version, or `Automatic`) only after it is known.
2. The user can see current phase, active Agent responsibilities, real turns/tools/files/outputs, and one next action without opening Advanced pages.
3. Route changes, Auto decisions, and Workflow selection are auditable events with a stable session/turn correlation.
4. A refresh or reconnect preserves the route label, Activity entry, and current next action.

### P2: Desktop E2E scenarios

Execute with mouse/keyboard in Electron and capture evidence:

- Fresh Task starts without route input; task options then selects Single agent.
- `/workflow` opens the picker and a published Workflow can be selected before sending the next goal.
- Auto handles a simple Task without creating a DAG, and a multi-responsibility Task creates a visible delegated/DAG run.
- Route lock is enforced after confirmation; refresh and Control Plane reconnect preserve it.
- Unknown and ambiguous Workflow commands show actionable errors and do not mutate the route.
- A child Agent view exposes real activity, while the parent remains on the canonical Task timeline.

## Remaining Gaps Before Release

- The implementation has focused Studio tests, but a fresh production Electron E2E for Auto/Single/Workflow is still required.
- Backend Auto thresholds and the explicit "no child DAG in direct mode" invariant need an integration test, not only UI model tests.
- The current mixed worktree is not a clean release baseline; route changes must be isolated by hunk before staging and verification.
- The current Desktop session was left on a Preview surface, so native toast click-through and route picker screenshots remain outstanding.
- Documentation should state that `Auto` is a policy default, not a user-selected workflow, and that `Single agent` can block rather than silently delegate.

## Final Vote

Proceed with the current reduction. Do not remove the route capability itself; remove its first-run prominence and unnecessary human decisions. The winning surface is:

```text
Goal -> Conversation -> (optional Task options override) -> Proposal/Run -> one Next action
```

This preserves the power of n8n/Airflow-style reusable workflows and the observability of Codex/Kimi-style agent execution without making every user operate an orchestration console.
