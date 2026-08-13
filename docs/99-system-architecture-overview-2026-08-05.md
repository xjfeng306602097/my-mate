# My Mate 系统全景架构

日期：2026-08-05  
基线：当前工作树，Git HEAD `dd8d1b8`，包含尚未提交的 Studio、Desktop、Control Plane 和 Runtime Worker 变更。  
用途：给产品、研发、测试和运维建立同一份系统地图。本文描述当前源码真实存在的边界，不把历史设计或下一阶段路线图当作已交付能力。

## 1. 一句话定义

My Mate 是一个以 Task/Conversation 为用户入口、以 MissionSpec 和受审 DAG 为规划协议、以 Native Agent Runtime 为执行核心、以 Desktop Workspace 能力为本机安全边界的多端 Agent 控制平台。

系统不是一个单纯的聊天客户端，也不是一个只编辑流程图的 Studio。它把下面五件事放在同一条可审计链路中：

1. 用户用自然语言描述任务并补充上下文。
2. 系统决定直接回答、复用 Workflow，或生成 Agent DAG Proposal。
3. 用户或 Autopilot 在策略边界内确认、执行和干预。
4. Worker 在本地或 Docker 隔离环境中运行模型、工具和文件任务。
5. 结果、证据、文件变更、质量判断和恢复记录回到同一个 Task。

## 2. 当前系统边界

### 2.1 用户端

| 端 | 定位 | 当前主要职责 |
| --- | --- | --- |
| Studio Web | 完整 PC 工作台 | Task 对话、DAG 审核、Agent 监督、Workflow/Agent/Provider/MCP/Skill/Memory 管理、运行观测。 |
| Electron Desktop | 本机可信 Host | 托管本地服务、保存凭据、选择 Workspace、发放文件能力、承载原生 Preview 和危险操作确认。 |
| Mobile | 移动控制面 | 创建/查看任务和 Run、审批、补充 Human Input、暂停/恢复/取消、身份与 Workspace 管理。 |
| CLI | 运维与验证入口 | Doctor、Run、Supervise、Scorecard、Evaluation、Trace、Replay、Recovery、Governance。 |

### 2.2 服务端与执行端

| 组件 | 事实责任 | 关键入口 |
| --- | --- | --- |
| API Gateway | 公开 API 白名单、Bearer 身份解析、Workspace 选择、HMAC 签名身份转发、SSE/WS 代理 | `services/api-gateway/src/app.ts` |
| Control Plane | 业务事实源、状态机、策略、调度、持久化、审计、恢复、投影 | `services/control-plane/src/app.ts`、`server.ts` |
| Runtime Worker | Provider-neutral Job 执行、Harness 适配、Workspace 隔离、Artifact/Handoff/Evidence 归一化 | `services/runtime-worker/src/worker-runtime.ts` |
| Artifact Worker | PDF/DOCX/PPTX/XLSX 生成、转换、提取、预览和格式验证 | `services/artifact-worker/worker.py` |
| Shared Types/Schemas/OpenAPI | 跨端协议、生命周期、身份、运行时消息和公开接口契约 | `packages/shared-types`、`schemas`、`openapi` |

### 2.3 迁移期兼容边界

- 新的 canonical 执行链只有一套 Native Agent Runtime。
- `services/execution-adapter` 目录目前只残留历史 `data/dist/node_modules`，没有源代码和 package，不是当前构建模块。
- Control Plane 仍保留少量 OpenClaw 字段兼容读取和 telemetry，不能据此把 OpenClaw 当成当前 Provider 或第二套 Runtime。
- Proposal-backed Task 走 AgentDag；未迁移的直接模板/旧 Session Plan 仍可走 Workflow Run/RunPlan/RuntimeEngine。两条路径共用 Worker、Workspace、Evidence、Artifact 和治理基础设施，但执行事实对象不同。

## 3. 总体运行拓扑

```mermaid
flowchart LR
  User["用户"] --> Studio["Studio Web"]
  User --> Mobile["Mobile"]
  User --> CLI["CLI"]

  Desktop["Electron Desktop Host"] --> Studio
  Desktop --> Native["Native dialogs / Workspace / Preview / Credential vault"]

  Studio --> Gateway["API Gateway :4030 / Desktop :6373"]
  Mobile --> Gateway
  CLI --> Gateway
  Gateway --> CP["Control Plane :4010 / Desktop :6372"]

  CP --> Stores["JSON or SQLite-backed stores"]
  CP --> Plugins["Capability / Plugin / MCP / Skill hosts"]
  CP --> Hub["Runtime Worker Hub"]
  Hub <--> Worker["Runtime Worker local or Docker"]
  Worker --> Providers["Codex / Claude SDK / GLM / Kimi / compatible APIs"]
  Worker --> Sandbox["Run-scoped Workspace"]
  CP --> ArtifactWorker["Artifact Worker Docker"]
  ArtifactWorker --> Deliverables["PDF / DOCX / PPTX / XLSX"]

  Desktop --> CP
  Native --> CP
```

Electron 打包模式使用固定本地端口 `6372/6373/6374` 托管 Control Plane、Gateway 和 Studio；独立开发模式默认使用 `4010/4030/5174`。Runtime Worker 默认 HTTP 端口为 `4040`，生产调度主要通过 Manager WebSocket 完成。

## 4. 逻辑分层

### 4.1 体验层

- Studio 把普通用户主路径压缩为 Tasks、Inbox、Library、Settings，并把工程与治理能力放入 Advanced。
- Mobile 以 Home、Tasks/Runs、Inbox、Create、Account 为主。
- CLI 不参与产品编排，只消费 Gateway 暴露的运维 API。
- Desktop 不保存第二份业务状态，只提供受控本机能力。

### 4.2 接入与身份层

- 客户端携带 Bearer token，可用 `X-My-Mate-Workspace-Id` 选择 membership。
- Gateway 根据 `MY_MATE_API_GATEWAY_IDENTITIES_JSON` 解析 principal 和 memberships。
- Gateway 使用 `MY_MATE_INTERNAL_AUTH_SECRET` 对请求身份签名。
- Control Plane 校验签名、重建请求上下文、执行 RBAC、按 Workspace 隔离 Store，并记录 mutation/denial audit。
- Desktop internal API 使用独立的 `MY_MATE_DESKTOP_BRIDGE_TOKEN`，不经过公共 Gateway allowlist。

### 4.3 任务与编排层

canonical 规划链：

```text
Session/Task
  -> MissionSpecContract
  -> OrchestrationDecision
  -> DagProposalRecord
  -> DagDefinition revision
  -> immutable AgentBindingSnapshot
  -> AgentDag
```

核心原则：

- MissionSpec 是任务目标真相。
- OrchestrationDecision 记录为什么选择 direct/template/dynamic/manual。
- Proposal 是人类审核容器，不是执行对象。
- DagDefinition 可编辑，但只包含 Agent selector，不包含密钥。
- Confirm 时统一校验图、解析版本、收窄权限并生成 pinned AgentDag。
- AgentDag 才是 Proposal 路径的执行真相，后续 Agent 编辑不会静默影响已确认任务。

### 4.4 执行与隔离层

- AgentDagRunner 执行 Agent/Reviewer/Human Gate 原生图。
- RuntimeEngine 执行历史 Workflow RunPlan、节点调度、条件边、失败恢复和 Worker Job。
- RuntimeDispatcher 统一 local、docker-worker 和兼容 adapter 的提交接口。
- DockerWorkerProvisioner 管理容量、排队、容器、lease、cleanup 和 reconciliation。
- RuntimeWorkerHub 用 WebSocket 管理 worker register、heartbeat、dispatch、control、event 和 evidence。
- Worker Harness 把 Codex app-server、Claude Agent SDK、GLM、Kimi/command stream 转成统一的 report、handoff、artifact 和 Evidence V2。

### 4.5 能力扩展层

- Capability Registry 统一工具定义、输入 Schema、风险等级、权限 scope、executor 和 timeout。
- Plugin Host 扫描 bundled/data/custom plugin roots；第三方 plugin 默认禁用。
- Browser、Web、MCP、Memory、Skill 通过能力层进入 Conversation tool loop。
- Skill 本身只提供指令和声明，不能凭 Skill manifest 获得额外权限。
- T2/T3 动作经 Conversation Action 和 Desktop 一次性授权；Worker script 只在 Docker 边界执行。

### 4.6 数据、证据与可恢复性层

- 业务 Store 通过统一 JSON Storage Backend 访问数据；默认 `file-json`，可切换 SQLite JSON record backend。
- Session conversation events、Run events、AgentDag events、Agent run events 分开保存，分别服务 UI、恢复和审计。
- 当前部署模型是**单进程、单写者、单数据目录**：Control Plane 启动时持有 data-directory lease，进程内 pub/sub 仅为该实例的 SSE 降低轮询。它不支持多个 Control Plane 进程共享同一个数据目录，也不是水平扩展架构；要扩展必须先替换为共享存储、跨进程事件总线和分布式 lease/fence。
- RunPlan、AgentBindingSnapshot、provider connection projection、workspace context 都会冻结，避免运行中配置漂移。
- Evidence V2 保留 sequence、provider/model、trace、tool lineage、usage、cost、redaction 和 artifact reference。
- Scorecard、Evaluation、Trace、Replay、ReplayPlan、Rerun、Failure Replay 是不同对象，不能混为一个“重试”按钮。

## 5. 核心对象关系

```mermaid
erDiagram
  WORKSPACE ||--o{ SESSION : owns
  SESSION ||--o{ SESSION_MESSAGE : contains
  SESSION ||--o{ MISSION_SPEC_REVISION : evolves
  SESSION ||--o{ DAG_PROPOSAL : reviews
  DAG_PROPOSAL ||--o| AGENT_DAG : compiles_to
  AGENT_DAG ||--o{ AGENT_TASK : contains
  AGENT_TASK ||--o| AGENT_RUN : executes_as
  AGENT_RUN ||--o{ AGENT_RUN_EVENT : emits
  AGENT_DAG ||--o{ AGENT_DAG_GATE : waits_on
  SESSION ||--o{ RUN : legacy_or_template_path
  RUN ||--|| RUN_PLAN : freezes
  RUN ||--o{ NODE_RUN : contains
  NODE_RUN ||--o{ RUNTIME_JOB : dispatches
  RUNTIME_JOB ||--o{ WORKER_EVIDENCE : emits
  RUN ||--o{ ARTIFACT : publishes
  SESSION ||--o{ TASK_CHECKPOINT : continues
  SESSION ||--o| TASK_WORKSPACE : binds
  TASK_WORKSPACE }o--|| LOCAL_PROJECT : targets
  RUN ||--o| WORKSPACE_CHANGE_SET : proposes
  WORKSPACE ||--o{ MEMORY : owns
  SESSION ||--o{ MEMORY_CONTEXT : freezes
```

### 5.1 容易混淆的对象

| 对象 | 它是什么 | 它不是什么 |
| --- | --- | --- |
| Task | Studio 的用户语言，当前由 Session/Mission projection 承载 | 不是独立第三套执行记录。 |
| Session | 对话、附件、任务上下文和审计 rail | 不等于一次 Run。 |
| Mission | Session 的业务化只读投影和 materialized workspace | 不是另一份任务事实源。 |
| DagProposal | 可审查的规划提案 | 不可直接执行。 |
| DagDefinition | 提案中的版本化图定义 | 不包含已解析密钥和可变 Provider secret。 |
| AgentDag | Proposal 路径的 pinned 执行聚合 | 不是 Workflow Template。 |
| Workflow Template | 可复用、可版本化的 authoring asset | 保存后不会自动运行。 |
| RunPlan | 模板路径的一次冻结编译结果 | 不随模板后续修改变化。 |
| AgentDefinition | 可复用 Agent 配置 | Run 时使用的是 immutable binding snapshot。 |
| Workspace Binding | Desktop 授权某 Session 使用哪个本机目录 | 不把原始路径交给模型或 Web 客户端。 |
| Change Set | Sandbox 相对源目录的待审文件差异 | 不会自动写回用户目录。 |

## 6. 两条当前执行路径

### 6.1 主路径：Proposal -> AgentDag

适用于 Conversation-first 自动 DAG、人工编辑 Proposal、Reviewer 和 Human Gate 场景。

```text
Message
 -> intent routing / MissionSpec evolution
 -> DagProposal review_ready
 -> user confirms
 -> compile AgentDag with pinned Agent versions
 -> background AgentDagRunner
 -> AgentTask / AgentRun / AgentResult / Gate / Evidence
 -> Session cards and Task workspace projection
```

这一条是新的产品主路径。`POST /api/sessions/:sessionId/runs` 识别 confirmed Proposal 后返回 `202`，后台启动 AgentDag，不再二次编译 legacy Workflow Run。

### 6.2 兼容路径：Template/Plan -> RunPlan -> RuntimeEngine

适用于直接模板 Run、旧 Session Plan、CLI/operator workflow、运行图/evaluation/replay 主线。

```text
Published Workflow Template
 -> strict validation
 -> RunRoute + initial/effective RunPlan
 -> NodeRun frontier
 -> RuntimeJob
 -> Dispatcher / Provisioner / Worker
 -> Report / Handoff / Artifact / Evidence
 -> Run completion / recovery / evaluation
```

这条路径仍是完整可运行能力，不应描述为“废弃代码”；但新的 Task Proposal 不应再绕回此路径重复编译。

## 7. 产品主循环

```mermaid
stateDiagram-v2
  [*] --> Understanding
  Understanding --> PlanReady: 目标足够清晰
  Understanding --> WaitingUser: 需要补充信息
  WaitingUser --> Understanding: 用户回复
  PlanReady --> WaitingConfirmation: Proposal 可审核
  WaitingConfirmation --> Running: 用户确认或策略允许
  WaitingConfirmation --> Understanding: revise / reject
  Running --> WaitingUser: Human Gate / Approval / Input / Change Review
  WaitingUser --> Running: resolve / approve / submit
  Running --> ReviewResults: 执行终态且有交付物
  Running --> Failed: 无恢复路径的失败
  ReviewResults --> Completed: 交付与质量状态明确
  Failed --> Running: retry / recovery replay / rerun
  Completed --> [*]
```

注意：这是用户态应消费的统一投影。底层 Session、AgentDag、AgentTask、Run、NodeRun、Job、Approval 和 Change Set 各有自己的状态机，不能由前端通过字符串拼接猜测。

## 8. 横向平台能力

| 能力域 | 已实现边界 |
| --- | --- |
| Provider | Workspace-scoped connection、managed/environment secret、model 列表/default、test/disable/reference migration/delete。 |
| Planner | rule-based、local-semantic、Claude tool-use template selection；错误回退到 rule-based；strict Run validation。 |
| Agent | versioned AgentDefinition、publish/disable、immutable binding、tool/skill/model/memory/context/workspace policy。 |
| DAG | Proposal、assignment、confirm/reject/supersede、条件、join、state reducer、Reviewer、Human Gate、retry/recovery/fork/state edit。 |
| Tools | Capability Registry、risk T0-T3、Conversation Action、schema validation、timeout、audit。 |
| Browser/Web | 公网搜索/抓取、SSRF 防护、Desktop 浏览器会话、Task-owned Preview、console/network evidence。 |
| MCP | stdio 与 Streamable HTTP、动态工具发现、risk override、加密 secret、Desktop-only stdio 管理。 |
| Skills | 20 个 bundled Skill、自动/显式激活、lockfile、quarantine、签名、升级差异审核、Docker script。 |
| Memory | canonical memory、candidate、snapshot、hybrid retrieval、overlay、recommendation、onboarding、sharing/sync、加密/备份/恢复。 |
| Artifact | 文本/代码持久化；PDF/DOCX/PPTX/XLSX 独立 Docker Worker 生成、转换和验证。 |
| Scheduling | once/interval/cron，创建新 Task 或恢复 Task，Run now/history/pause/enable/delete。 |
| Supervision | proactive alerts、Autopilot controller、watchdog、repair guidance、Task Guidance、Mission UI Plan。 |
| Quality | Scorecard、Evaluation、Evidence snapshot、Trace、Replay、Replay Plan、Rerun、Failure Replay。 |
| Governance | Workspace RBAC、hash-chain audit、Registry advisory/enforced proposal/review/apply。 |

## 9. 当前成熟度结论

### 9.1 已形成技术闭环

- 多端通过 Gateway/Control Plane 操作同一套 Workspace-scoped 业务事实。
- Conversation -> Proposal -> AgentDag -> Human Gate -> 结果的通用控制流已有真实 Desktop 证据。
- 模板 Run -> Worker -> Evidence -> Scorecard/Evaluation/Replay 的 operator loop 已落地。
- Desktop Workspace 不直接挂载到 Worker；写入先进入隔离副本，再形成 Change Set 审核。
- Provider、MCP、Skills、Memory、Artifact、Schedule、Governance 均有后端、API 和 Studio 管理面。
- 进程重启后的 Runtime、Evaluation、Conversation Checkpoint、AgentDag 和 Schedule 续回有明确 watchdog/recovery 入口。

### 9.2 仍需保持诚实的边界

- 当前工作树不是 clean release candidate；大量实现和文档尚未提交。
- Studio 普通用户长任务体验尚未收口，详见 `docs/98-studio-product-review-and-next-priorities-2026-08-05.md`。
- Agent Conversation 的真实工具/命令/中间产出展示仍不完整。
- Turn lease 对工具副作用的 fencing、Desktop Change Set Apply 的稳定幂等键仍是 P0 门禁。
- Static Preview 已交付；受监督开发服务器 Preview `TW-05` 未交付。
- Mobile 尚无生产登录、token refresh/recovery、push notification 和离线策略。
- 文件 JSON 是当前默认 backend；SQLite 已实现且可迁移，但不能假设所有环境默认启用。
- OpenAPI 覆盖主要公开接口，但 Control Plane 实际路由面更大；internal Desktop/Runtime 接口不应暴露给普通客户端。
- Provider live acceptance 是显式 opt-in，默认 deterministic test 不代表所有真实模型均在线可用。

## 10. 代码规模与维护信号

当前主要源码规模（不含依赖和构建产物）：

| 区域 | 文件数 | 约行数 | 维护判断 |
| --- | ---: | ---: | --- |
| `services/control-plane/src` | 240 | 89,361 | 能力完整，但 composition root 和领域边界需要持续拆分。 |
| `apps/studio/src` | 35 | 45,048 | `app.js` 约 23.6k 行，是最明显的前端模块化风险。 |
| `packages/shared-types/src` | 7 | 14,939 | 大头为 OpenAPI generated types；应坚持生成校验。 |
| `apps/mobile/app + lib` | 18 | 16,105 | Task screen 和 projection helper 体量偏大。 |
| `services/runtime-worker/src` | 25 | 3,193 | 边界相对清晰。 |
| `apps/desktop/src + electron` | 12 | 3,825 | 能力已拆分为 host 模块，main process 仍承担较多编排。 |
| `apps/cli/src` | 19 | 1,359 | 命令与 API client 分离良好。 |
| `services/api-gateway/src` | 5 | 740 | 轻量 BFF，核心复杂度在 allowlist 和身份签名。 |

## 11. 相关文档

- Studio 当前能力：`docs/97-studio-current-feature-inventory-2026-08-05.md`
- Studio 产品评审：`docs/98-studio-product-review-and-next-priorities-2026-08-05.md`
- 模块和实现：`docs/100-system-module-core-implementation-2026-08-05.md`
- 业务流程：`docs/101-system-business-flow-architecture-2026-08-05.md`
- 数据/API/安全/运维：`docs/102-system-data-api-security-operations-2026-08-05.md`
- 文档索引和成熟度：`docs/103-system-documentation-index-and-maturity-2026-08-05.md`
