# Task Orchestration and Notification Architecture

日期：2026-08-05  
范围：Conversation-first Task、Auto/Single/Workflow 路由、DAG 投影和 Windows 通知

## 1. 执行形状

```mermaid
flowchart LR
  U[User goal] --> C[Conversation understanding]
  C --> A{Route override?}
  A -->|Single| D[Main Agent direct]
  A -->|Published Workflow| W[Validated durable DAG]
  A -->|None| P[Orchestration policy]
  P -->|small| D
  P -->|specialist mix| G[Delegated Agents]
  P -->|long/recovery/gate/parallel| W
  D --> T[Canonical Task guidance]
  G --> T
  W --> T
  T --> N[Next action + Activity]
  N --> H[Human Gate or delivery action when required]
```

Auto is selected by the backend policy. The UI only exposes explicit overrides. A published Workflow is an input to validation, not a bypass around permission, budget or Human Gate checks.

Direct/Single is a hard orchestration constraint: route resolution cannot create a child AgentDag. Missing capability must project a clarification or blocked state instead of silently changing the execution shape.

## 2. Canonical Task projection

`deriveTaskGuidance` is the product-facing state machine. It consumes session status, run status, runtime graph, pending decisions, Change Set, Proposal and quality evidence. It returns:

- lifecycle phase;
- status label and tone;
- one `primaryAction` and label;
- progress and active node;
- reason text for the current state.

`renderTaskGuidance`, the Task Guide rail and Decision Queue consume the same projection. The Guide intentionally calls the lightweight guidance model directly so a partial refresh can preserve the DAG Activity entry before Provider/setup resources finish loading.

## 3. Agent observability

Agent delegation projections contain assignment, child Session, messages, actions, durable events, artifacts and acceptance evidence. Studio groups actions by persistent `turn_request_id` and renders:

- human-readable Conversation turns;
- command/tool input and output in Activity;
- changed files and deliverables in Outputs;
- event-stream updates with sequence-based reconnect;
- running/blocked/completed status in the Task Guide.

Protocol fields stay in Technical evidence. A missing child event stream must not be replaced by a generic “Agent is preparing” message when persisted messages/actions are available.

## 4. Human Gate and side effects

The Task Guide and Agent drawer expose Gate controls in context. Input Gates render a textarea; approval Gates render Approve/Reject. Resolution calls the durable AgentDag gate endpoint. Turn Lease abort/fencing is checked before Action creation, after authorization, immediately before side effects and before result persistence. A stale Turn cannot publish a successful side-effect result.

Desktop Change Set Apply sends a stable key derived from the same user confirmation intent. The Control Plane stores a request digest and returns a replayed terminal response for the same key; conflicting payloads fail with an explicit conflict.

## 5. Notification projection

`materializeAttentionNotifications` projects pending approvals, human input, AgentDag Gates and recent Task completion into durable Notification records. Gate IDs and Session IDs form deterministic notification IDs. A persisted completion cursor establishes an upgrade watermark and prevents historical completion spam. Resolved attention is dismissed on the next materialization.

AgentDag Gate projection is restricted to existing, visible Sessions. Orphaned, archived, or hidden Task notifications are dismissed during materialization so navigation cannot target a missing Task.

Electron `DesktopNotificationHost` de-duplicates IDs on disk, suppresses historical completion records older than its local baseline, and calculates a normalized navigation target. The main process consumes only the three Studio navigation surfaces and carries the Session query parameter.

## 6. Verification status

Passed in this worktree:

- Studio route/status/timeline focused suites;
- Studio full `npm run check` from the route/status Sol batch;
- Control Plane notification projector and schedule tests (`7/7`);
- shared OpenAPI generated type check;
- Desktop notification/security focused tests (`16/16`);
- Turn fencing focused and extended regression (`68/68`, reported by Sol).

Not yet a clean release baseline:

- the worktree contains historical mixed modifications;
- a fresh production Desktop E2E for the complete Auto/Single/Workflow and notification flow is still required;
- final staged hunk ownership and immutable-HEAD verification remain release work;
- native Windows toast needs one live manual click-through in the current Desktop session.

The product decision and five-role vote are recorded in `docs/107-route-mode-design-vote-2026-08-05.md`. Current mouse-driven routing evidence is indexed under `docs/evidence/desktop-task-routing-notifications-20260805/`.
