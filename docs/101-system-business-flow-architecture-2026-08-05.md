# My Mate 业务流程架构

日期：2026-08-05  
目标：用端到端链路说明用户动作如何变成 durable state、执行、人工决策和交付结果。

## 1. 流程设计原则

1. Conversation 是主入口，但文字叙述不是状态真相。
2. 所有长任务必须有 durable object、明确 owner 和可恢复 checkpoint。
3. Proposal/Approval/Human Input/Change Set 的“等待”必须持久化，不能只存在于模型上下文。
4. 规划和执行分离；可编辑图不能在未确认时获得执行权。
5. Provider、Agent、Skill、Tool、Workspace 权限在执行前解析并冻结。
6. 外部副作用必须有风险分级、授权、幂等和审计。
7. HTTP 成功只表示命令被接受或处理，不等于业务已经成功。
8. 结果必须有 artifact/evidence/quality 事实，不能只靠 assistant 声称“完成”。

## 2. 主流程 A：创建一个 Conversation-first Task

```mermaid
sequenceDiagram
  actor U as User
  participant UI as Studio/Mobile
  participant G as API Gateway
  participant CP as Control Plane
  participant P as Conversation Provider
  participant S as Stores

  U->>UI: 输入目标、约束、文件和验收标准
  UI->>G: POST /api/sessions
  G->>CP: signed identity + workspace
  CP->>S: Session + initial message + Mission facts
  CP-->>UI: Task workspace projection
  UI->>G: POST /sessions/:id/messages
  G->>CP: authenticated turn
  CP->>S: acquire ConversationTurnLease + checkpoint
  CP->>CP: intent route + memory recall + MissionSpec evolution
  CP->>P: prompt + frozen context + allowed tools
  P-->>CP: streamed text/tool calls
  CP->>S: messages, actions, events, usage, checkpoints
  CP-->>UI: SSE/WS workspace.updated and stream events
  CP->>S: release lease / terminal checkpoint
```

关键实现：

- `createSession` 生成 Session，并确保 Workspace/identity ownership。
- 每个 provider turn 先获取 `ConversationTurnLease`；并发 Continue 应被拒绝或恢复到已有 turn。
- `routeConversationIntent` 区分普通对话、Memory 指令、任务推进和文件意图。
- `ensureCoreMemorySnapshot` 冻结进入 Session 的核心 Memory；turn 级 recall 另有 exact context ledger。
- 每个工具调用先写 `ConversationAction`，用于进度、审批、恢复和 Agent Activity。
- 长 turn 写 `TaskCheckpoint`，服务断线、进程重启和自动 continuation。

## 3. 主流程 B：从目标生成并确认 Agent DAG

### 3.1 规划

```mermaid
sequenceDiagram
  actor U as User
  participant Main as Main Agent / Planner
  participant CP as Control Plane
  participant Reg as Agent/Skill/Capability Registry
  participant Store as Proposal Stores

  U->>Main: 请求复杂任务
  Main->>CP: dag_propose 或 planner DAG draft
  CP->>CP: 读取 MissionSpec + OrchestrationDecision
  CP->>Reg: 解析 Agent selectors、skills、tools、models
  CP->>CP: normalize + validate DagDefinition
  CP->>Store: DagProposal(review_ready)
  CP-->>U: Proposal、风险、Agent 分工、Workspace 要求
```

Proposal 来源可以是：

- Main Agent 原子 `dag_propose`；
- planner/template 生成；
- Studio Workflow authoring 后作为 Task route；
- legacy Proposal 读取时升级。

系统通过 unresolved Proposal convergence 防止 Main Agent 每轮重复创建竞争图。

### 3.2 审核与编译

```mermaid
sequenceDiagram
  actor U as User
  participant UI as Studio
  participant CP as Control Plane
  participant Reg as Registries
  participant DAG as AgentDag Stores

  U->>UI: 编辑 assignment / skills / tool intent
  UI->>CP: PATCH proposal assignments
  CP->>CP: Workspace authorization check
  U->>UI: Approve & start
  UI->>CP: POST proposal confirm
  CP->>Reg: resolve exact Agent versions and Provider bindings
  CP->>CP: intersect permission ceiling and validate entire graph
  CP->>DAG: atomically create AgentDag + AgentTasks + protocol messages
  CP->>CP: store compiled_agent_dag_id on Proposal
  CP-->>UI: confirmed Proposal / accepted background run
```

Fail-closed 条件包括：

- graph invalid、cycle、dangling edge、invalid join/state mapping；
- Agent/version 不存在或未发布；
- required skill/capability 不可用；
- permission ceiling 不允许；
- 需要本机写入但没有有效 sandbox-write Workspace Binding；
- Provider/model binding 不可解析。

失败时 Proposal 保持 `review_ready`；部分创建的 draft DAG/Task/message 会清理，避免半张图可执行。

## 4. 主流程 C：AgentDag 执行

```mermaid
flowchart TD
  Start["AgentDag ready"] --> Lease["Acquire DAG lease"]
  Lease --> Ready["Find ready nodes by dependency, join and condition"]
  Ready --> Kind{"Node kind"}
  Kind -->|agent| Agent["Create AgentRun and child Session if delegated"]
  Kind -->|reviewer| Review["Run reviewer structured contract"]
  Kind -->|human_gate| Gate["Persist Gate and waiting_human"]
  Agent --> Provider["Conversation Provider tool loop"]
  Review --> Verdict["criteria/issues/required revisions/outcome_path"]
  Provider --> Result["Persist AgentResult, events, messages, artifacts"]
  Verdict --> Result
  Result --> State["Reduce state_output into shared DAG state"]
  State --> Route["Select explicit outcome edge"]
  Route --> Ready
  Gate -->|resolved| Ready
  Ready --> Done{"All terminal / End reached?"}
  Done -->|no| Ready
  Done -->|yes| Aggregate["Final aggregation and Session projection"]
```

### 4.1 Ready 判定

- DAG 必须处于可执行状态且 runner lease 有效。
- 节点依赖必须满足 `all`、`any` 或 `quorum` join。
- condition 从 bounded shared state path 取值；未命中分支可 skip，不等于 failure。
- Human Gate 未解决时，相关后继保持等待。
- retry budget、tool budget、token/time budget 均受 persisted policy 限制。

### 4.2 Agent 节点

- 由 pinned `AgentBindingSnapshot` 创建 AgentRun。
- 可创建 hidden child Session 承载被委派 Agent conversation，但 parent Task 通过 `AgentDelegationProjection` 展示。
- tool loop 使用 Agent 允许工具与 Skill 收窄后的交集。
- Provider blocked 和 Workspace runtime blocked 会转为 `waiting_human`，不是伪装成普通失败。

### 4.3 Reviewer 节点

- Reviewer 是普通可绑定 Agent 角色，不通过 Agent 名称硬编码。
- 结果优先使用 structured verdict，包含 criteria、issues、required revisions、明确 outcome path。
- legacy text verdict 只作为兼容 fallback。
- `blocked` route 必须显式存在；不能把未路由 gate 自动当 success。

### 4.4 终态与聚合

- 所有 required nodes 终态或 explicit End 到达后聚合。
- 聚合失败必须保持可见，不能覆盖真实子任务结果。
- 最终 `runtime_facts` 应作为 Agent/model/tool/artifact/verification 的 canonical 事实给 UI 使用。
- start/terminal DAG cards、结果和可下载 Artifact 投影回 parent Session。

## 5. 主流程 D：旧模板/直接 Run

```mermaid
sequenceDiagram
  actor C as Studio/Mobile/CLI
  participant CP as Control Plane
  participant Compiler as RunPlan Compiler
  participant Engine as RuntimeEngine
  participant D as Dispatcher
  participant W as Runtime Worker

  C->>CP: POST /api/runs or Session Run without Proposal
  CP->>CP: strict template/input/registry validation
  CP->>Compiler: compile frozen RunPlan
  Compiler-->>CP: nodes, edges, frontier, bindings, policy
  CP->>CP: atomically persist Run bundle
  CP->>Engine: queue ready nodes
  Engine->>D: dispatch RuntimeWorkerJob
  D->>W: provision/register/dispatch
  W-->>D: ACK + events + evidence + handoff
  D->>Engine: normalized reports
  Engine->>CP: update Job/NodeRun/Run/Plan and unlock frontier
  CP-->>C: graph/supervise/events/artifacts
```

Run creation默认 strict validation；只有用户显式确认才应使用 `warn` 继续，`bypass` 是受限兼容/测试能力。

### 5.1 Run bundle

一次创建应同时持久化：

- Run identity 和 status；
- RunRoute snapshot；
- initial plan 和 effective plan；
- compiled NodeRuns；
- frontier；
- policy/planner context；
- source Session/Template lineage。

这样即使模板、Agent 或 Provider Connection 后续修改，Run 仍可审计、replay 和 rerun。

### 5.2 RuntimeEngine 状态推进

- `queued -> running -> completed|failed|cancelled`；可中间 `paused`、`waiting_human`。
- Worker report 的 accepted/running/waiting_human/completed/failed/cancelled 驱动 Job 和 NodeRun。
- 成功 handoff 通过 port/condition 解锁后继。
- 失败时 retry 优先于 failure recovery edge。
- 匹配 recovery edge 后 Run 可继续，最终可“completed with recovered failures”。
- 未匹配失败、terminal failure handoff 或 dispatch failure 使 Run 失败。

## 6. 主流程 E：Runtime Worker 调度

```mermaid
sequenceDiagram
  participant E as RuntimeEngine
  participant D as WorkerRuntimeDispatcher
  participant P as DockerWorkerProvisioner
  participant H as RuntimeWorkerHub
  participant W as Worker

  E->>D: dispatchJob(job)
  D->>D: capacity / queue / timeout policy
  D->>P: provisionWorker(request)
  P->>H: expect worker id/token/lease
  P->>W: docker run with bounded resources
  W->>H: worker.register
  H-->>W: worker.registered + heartbeat interval
  D->>H: job.dispatch
  W-->>H: job.ack accepted
  W-->>H: worker.evidence sequence N
  W-->>H: worker.event sequence N
  H-->>D: idempotent normalized callbacks
  D-->>E: reports/events
  E->>P: release/cleanup after settle
```

### 6.1 Placement

- 低风险 deterministic task 可使用 in-process/local worker。
- Codex/Claude/GLM/Kimi real Agent Harness 默认 Docker。
- 带 project local repo 或 write/shell/git/rename/delete 能力的任务强制 Docker。
- 原始 Desktop project 不 bind-mount 进 Worker。

### 6.2 Worker lifecycle

- Worker 注册 build provenance、capabilities、supported harnesses。
- heartbeat 维持 liveness；stale worker 触发 reconciliation/recovery。
- 一个 Worker 同时只执行一个 Job。
- Job ACK 明确 accepted/duplicate/busy/unsupported/invalid。
- cancel 可 abort；native human gate 支持 resume；普通 Provider Harness 不伪装 pause 支持。
- event/evidence 使用 sequence 和 idempotency key 去重。

## 7. 主流程 F：Human Gate、Approval 和 Human Input

三者业务含义不同：

| 对象 | 用途 | 解决方式 |
| --- | --- | --- |
| AgentDag Gate | DAG 图中的原生人工节点 | resolve gate，继续同一个 pinned DAG。 |
| Approval | Runtime/Tool/Registry 等动作批准 | approve/reject approval record。 |
| Human Input | 任务缺少结构化信息 | submit schema-valid value。 |

### 7.1 Human Gate

1. Runner 到达 `human_gate` 节点。
2. 创建 durable AgentDagGate。
3. DAG 进入 `waiting_human`，不调用模型替用户决定。
4. Inbox/Task projection 展示 gate。
5. 用户 approve/reject/submit；记录 resolver 和 payload。
6. auto-resume gate 由 supervisor 继续同一 DAG。

### 7.2 Conversation Action 风险授权

1. Provider 请求 tool。
2. Capability Registry 校验 schema、permission、executor 和 risk。
3. T0/T1 可在策略允许时执行。
4. T2/T3 action 写 `pending_approval`。
5. Desktop 发起一次性 native confirmation，并把 attestation 回传。
6. allow 才执行；deny 写 terminal tool error 并返回模型。

审批不是“弹窗状态”，Action 和 Approval 均持久化，刷新或断线后仍可恢复。

## 8. 主流程 G：Workspace 绑定、执行和 Change Set

```mermaid
sequenceDiagram
  actor U as User
  participant D as Desktop Host
  participant CP as Control Plane
  participant W as Worker Sandbox
  participant UI as Studio Inbox

  U->>D: native folder picker
  D->>D: canonicalize root + issue opaque capability
  D->>CP: internal register project/binding
  CP->>CP: bind TaskWorkspace to Session
  U->>CP: confirm write-capable Proposal
  CP->>D: request sandbox-write authorization if needed
  D->>U: native confirmation
  D->>CP: register upgraded binding
  CP->>W: filtered Run-scoped copy / context snapshot
  W->>W: execute and mutate private project copy
  W-->>CP: artifacts/evidence + terminal report
  CP->>CP: diff baseline vs sandbox -> Change Set pending
  CP-->>UI: Task/Inbox Change Set review
  U->>D: Apply or Reject
  D->>CP: internal apply with binding/capability/idempotency
  CP->>CP: rehash source+sandbox, backup, apply, rollback on failure
  CP-->>UI: applied/rejected/conflict/in-progress result
```

### 8.1 Read context

- 只有用户显式 `Use as context` 的文件进入 Session attachment。
- snapshot 最大 16 文件、256 KiB/文件、1 MiB 总量。
- 每个文件和 manifest 使用 SHA-256。
- Worker 只看到 `.my-mate/context/<job>` 中的 materialized copy，不知道原目录 sibling。

### 8.2 Write workspace

- `snapshot-read` 不足以确认 write-capable Proposal。
- Autopilot 可以消费已有 binding，但不能自行创建本机 capability。
- Run workspace 是 source 的过滤副本，排除 VCS、dependency/build cache、credentials、`.env`、private keys 和 symlink。
- Workspace-bound Run 使用单 dispatch lane，避免多个 Worker 并发写同一副本。

### 8.3 Apply

- Change Set 默认 `pending`，绝不自动 write-back。
- public Web route 不能 apply Desktop-bound Change Set。
- Apply 前验证 source baseline 未被用户修改、sandbox 结果未被替换、binding/capability 未失效。
- 多文件 apply 有 temporary file、backup 和 rollback。
- conflict、apply_failed、in_progress、invalid binding 是不同业务状态。

## 9. 主流程 H：Artifact 文件任务

### 9.1 格式解析

Conversation 根据用户请求、附件和目标名称决定：

- 普通 text/code artifact：直接持久化和发布；
- PDF/DOCX/PPTX/XLSX：进入 Artifact Worker；
- 不支持 binary：保留下载，不冒充已验证转换。

### 9.2 执行链

```text
Conversation tool
 -> resolve output target
 -> T2 one-time Desktop approval when needed
 -> ArtifactWorker preflight (Docker + pinned image)
 -> network-disabled Docker generation/conversion
 -> manifest/digest/magic/structure/preview verification
 -> stage Task artifact
 -> optional Workspace Change Set
 -> Session completion message with real download link
```

Autonomy：

- `review_first`：先审核再执行。
- `assisted`：需要人类 start。
- `autopilot`：controller 可调度，但不能跳过 approval/change review。

## 10. 主流程 I：Memory 生命周期

```mermaid
flowchart TD
  Turn["Conversation turn"] --> Recall["Automatic recall / snapshot / overlay"]
  Recall --> Context["Frozen turn memory context"]
  Context --> Provider["Provider call"]
  Provider --> Extract["Rule/model-assisted extraction"]
  Extract --> Candidate["Memory candidate"]
  Candidate --> Policy{"Risk + autonomy policy"}
  Policy -->|auto allowed| Commit["Create/update/delete canonical memory"]
  Policy -->|review required| Inbox["Pending review"]
  Inbox -->|approve| Commit
  Inbox -->|reject| Rejected["Retain review evidence"]
  Commit --> Index["Hybrid retrieval index / optional KG"]
  Index --> Recommend["Future task recommendation"]
  Recommend --> Feedback["used/helpful/not helpful/dismissed"]
  Feedback --> Ranking["Effectiveness and ranking"]
```

### 10.1 Recall

- Core Session snapshot 冻结创建时适用的 user/workspace/project memories。
- 每个 Provider turn 另写 exact context ledger，记录真正注入了哪些 memory version。
- overlay 允许 Task 临时覆盖，不修改 canonical memory。
- hybrid retrieval 组合 lexical 和 optional embedding；embedding 不可用时明确 fallback。

### 10.2 Mutation

- explicit user memory 和 inferred/background candidate 使用不同风险策略。
- private memory envelope encryption；restricted memory 不进入普通 snapshot。
- update/supersede/delete/restore/purge 有 version 和 provenance。
- team/org collection、share/suggest/conflict resolution 不直接覆盖 owner memory。

### 10.3 Operations

- maintenance sweep、retention、index rebuild、KG sync。
- key rotation、integrity scan、encrypted backup、verify/restore、hard purge。
- external source 支持 push ingest 或 MCP sync，保留 sync run 和 conflict。

## 11. 主流程 J：Scheduled Task

1. 用户创建 once、interval 或 cron schedule，指定 timezone、Task 目标、Provider Connection 和 autonomy。
2. Store 计算 next run time 并保存 pre-authorization 边界。
3. Control Plane 每 15 秒扫描 due schedules，并有 scan-running 防重入。
4. Runner 创建新 Session 或恢复指定 Session。
5. 通过正常 Conversation/Run/Autopilot 路径推进，不绕过 strict validation、Workspace 和决策 gate。
6. 每次结果写 schedule run history；Studio 可 Run now、查看历史、pause/enable/delete。

## 12. 主流程 K：Autopilot 和 Proactive Supervision

### 12.1 Supervisor

扫描以下事实：

- Provider/Workspace/Workflow 配置 blocker；
- unresolved gate、Approval、Human Input、Change Set；
- stalled/failed Run 或 AgentDag；
- missing/failed quality evidence；
- Autopilot handoff。

Alert 用 fingerprint 去重，记录 occurrence、severity、recommended action，可 resolve，并进入 Tasks/Inbox。

### 12.2 Autopilot Controller

Controller 持久化 mode、status、phase、iteration、max runtime、next tick、last action、pending gate 和 handoff reason。

推进顺序：

```text
verify readiness
 -> start accepted work
 -> supervise execution
 -> stop at required human gate
 -> retry only inside policy budget
 -> create deterministic scorecard/evaluation
 -> complete or hand back
```

Autopilot 不是无限循环 Agent，也不拥有额外文件/工具权限。iteration、runtime、retry、budget、permission 和 human decision 仍是硬边界。

## 13. 主流程 L：质量、Replay 和 Recovery

### 13.1 Scorecard

- `pipeline-v1` 是确定性、持久化、可重复的检查集合。
- 检查 runtime、contract、evidence、usage、artifact/control 等完整性。
- 成功 Run 不自动等于 scorecard pass。

### 13.2 Evaluation

- verdict 维度：pipeline、contract、evidence、usage、quality。
- `none` 明确 `quality=not_evaluated`。
- `deterministic-v1` 只评估 policy 标记的质量断言。
- `model-v1` 是 opt-in 独立 judge queue；judge error 不改写 source Run 结果。

### 13.3 Trace

把 Run、Node、Job、Model、Tool、Handoff、Artifact、Control 投影成一棵 trace tree；来源是持久化事件和 Evidence，不是 stdout 拼接。

### 13.4 Audit Replay

- Replay 从 event/evidence reducer 重建 projection，与 canonical store 做 diff。
- 完整 Evidence V2 Run 可得到 `pass`；legacy 信息不足应返回 `partial`，不能假装精确。
- Replay 不执行模型或工具。

### 13.5 Replay Plan 和 Rerun

- Replay Plan：根据 scorecard/evaluation/replay 生成非执行改进计划。
- Rerun：从 source Run frozen effective plan 创建新的 linked Run，可覆盖少量 input；使用 Idempotency-Key。

### 13.6 Failure Replay

- 只重放一个 failed Node 的真实执行。
- 从 source Job 冻结 job/input/runtime identity 创建新 Job。
- 与 audit Replay 是不同对象。
- cleanup/lease/timeout compensation 完成后才能安全恢复容量。

### 13.7 Startup Recovery

Control Plane 启动时依次处理：

- pending evaluations；
- runtime state reconcile 和 redispatch；
- timeout compensation；
- requested failure replay；
- interrupted Conversation checkpoints；
- AgentDag recovery；
- due schedules。

运行中 watchdog 继续扫描 AgentDag、timeout、memory maintenance 和 schedules。

## 14. 主流程 M：Registry Governance

### 14.1 Advisory

受保护 mutation 可直接执行，同时记录 audit 和 readiness warning。

### 14.2 Enforced

```mermaid
stateDiagram-v2
  [*] --> Proposed
  Proposed --> Approved: independent review threshold met
  Proposed --> Rejected: reviewer rejects
  Approved --> Applied: baseline digest unchanged
  Approved --> Conflicted: resource changed after proposal
  Rejected --> [*]
  Applied --> [*]
  Conflicted --> [*]
```

- Proposal 冻结 mutation payload 和 resource baseline digest。
- self approval 可按 policy 禁止。
- approve 和 apply 是分离动作。
- apply 检测 drift；conflict 不覆盖并发修改。
- Agent、Skill、Template publish/archive 等 protected lifecycle 使用同一机制。

## 15. Provider Connection 生命周期

1. 用户选择 preset/runtime/protocol，配置 endpoint、models、default model。
2. Credential 使用 managed encrypted secret 或 environment reference。
3. 保存只代表 configured，不代表 verified。
4. Test 发真实/配置级 probe，写 verification status 和 bounded error。
5. AgentDefinition 绑定 connection/model；Run/AgentDag confirm 时解析成 frozen snapshot。
6. Disable 阻止新绑定但保留历史运行。
7. References 返回当前依赖；Migration 批量替换可迁移引用。
8. 没有未来依赖后才允许永久删除；secret value 从不返回客户端。

## 16. 失败处理矩阵

| 失败点 | 持久化事实 | 用户可选动作 |
| --- | --- | --- |
| Provider 未配置/不可用 | AgentRun waiting/blocked、alert、connection error | 配置/验证 Connection 后 resume/retry。 |
| Proposal 校验失败 | Proposal 保持 review_ready + validation error | 修改 assignment/graph/Workspace authorization。 |
| Human Gate | Gate open + DAG waiting_human | approve/reject/submit。 |
| Tool T2/T3 未授权 | ConversationAction pending_approval | allow/deny。 |
| Worker 无容量 | RuntimeJob queued + reason/deadline | 等待、取消、扩容。 |
| Worker stale/crash | lease/reconciliation/compensation | 自动恢复、scan、failure replay。 |
| Node 执行失败 | NodeRun/AgentTask failed + evidence | retry、failure route、state edit/fork。 |
| Workspace conflict | Change Set conflict/blocked | 查看差异，重新运行或人工合并。 |
| Artifact Worker 不可用 | structured artifact error | 启动 Docker/准备 pinned image 后重试。 |
| Quality 不足 | scorecard/evaluation finding | 修复、rerun、人工接受边界。 |
| Materializer drift | verify diff | rebuild projection；canonical stores 不被 projection 覆盖。 |

## 17. 业务完成定义

Task 只有同时满足适用条件时才应向用户呈现“完成”：

1. canonical execution object 达到 terminal success 或明确 recovered success。
2. unresolved Human Gate/Approval/Human Input/Change Set 不再阻塞。
3. 用户要求的 deliverable 已持久化，并能 preview/download/open。
4. Workspace 写入任务的 Change Set 已 applied，或用户明确选择仅保留 Task。
5. 必要的 acceptance criteria 有 verification evidence。
6. quality 状态被明确表达；没有质量检查时只能说“未评估”，不能说“可信”。
7. final Session message 和 Task projection 与底层事实一致。

这一定义是后续统一 Task 状态、CTA 和验收用例的基础。
