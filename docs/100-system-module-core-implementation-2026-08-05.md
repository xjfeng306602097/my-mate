# My Mate 模块与核心实现

日期：2026-08-05  
范围：按当前源码目录说明模块责任、核心实现、关键状态和依赖。  
阅读建议：先读 `docs/99-system-architecture-overview-2026-08-05.md`，再按本文件定位代码。

## 1. 仓库模块地图

```text
apps/
  studio/             Web 工作台和静态同源代理
  desktop/            Electron 本机 Host 和 Windows 发布
  mobile/             Expo / React Native 移动控制面
  cli/                Gateway-only 运维 CLI
services/
  control-plane/      业务事实源、编排、运行、治理、存储
  api-gateway/        公开 API/BFF、身份签名、路由白名单
  runtime-worker/     隔离 Job 执行和 Provider evidence 适配
  artifact-worker/    Office/PDF 文件生成与转换
packages/
  shared-types/       跨模块 TypeScript DTO 和运行时协议
schemas/              JSON Schema 源
openapi/              公开 Control Plane API 契约
plugins/              bundled capability plugins
skills/               bundled Skill packages
scripts/              构建、smoke、验收、报告和发布工具
docs/                 架构、决策、交付、证据和运维记录
```

## 2. Studio Web

### 2.1 责任

Studio 是完整桌面业务界面，但不持有业务事实。它从 Gateway 加载 projection，并通过公开 API 或 Electron preload 的命名能力执行动作。

核心功能已经由 `docs/97-studio-current-feature-inventory-2026-08-05.md` 逐项列出，本节聚焦实现结构。

### 2.2 核心入口

| 文件 | 实现责任 |
| --- | --- |
| `apps/studio/index.html` | 应用 shell、依赖入口。 |
| `apps/studio/server.mjs` | 静态文件服务，同源代理 `/api/*` 到 Gateway；默认 `5174 -> 4030`。 |
| `apps/studio/src/app.js` | 状态容器、API client、路由、render、事件绑定、Desktop bridge、所有主业务 workspace。 |
| `apps/studio/src/styles.css` | 全局布局、Task shell、drawer/modal、graph、responsive。 |
| `apps/studio/scripts/check.mjs` | JS syntax、unit/UI model、静态契约检查。 |

`app.js` 当前约 23.6k 行，既是 composition root 也是主要 view/controller。它已经抽出一批 pure model，但 Task、Registry、Memory、Settings 和 API client 仍高度集中，是当前最大前端维护风险。

### 2.3 已抽离的纯模型

| 模块 | 核心实现 |
| --- | --- |
| `task-workspace-model.js` | Task center mode、右栏 tabs、Proposal presentation、Guide steps、Runbook、Agent drilldown、Outputs 去重、Preview mount 决策。 |
| `conversation-timeline-model.js` | 按 turn 聚合消息与 Conversation Action，工具步骤分类、折叠、等待/失败状态和多语言 copy。 |
| `task-guidance-model.js` | 把 Session/Run/Decision/Result 压缩为用户阶段、signals 和唯一推荐动作。 |
| `task-intelligence-model.js` | autonomy、repair guidance、result quality。 |
| `workspace-snapshot-model.js` | SSE/polling snapshot 接受规则、同 Session/Run 校验、active turn merge。 |
| `workspace-change-diff-model.js` | Change Set 列表/选择/merge、状态和文件元数据。 |
| `proposal-workspace-authorization.js` | 从 Proposal/assignment 判定是否需要 Workspace write。 |
| `agent-conversation-presenter.js` | 去除内部 protocol prompt、解析结构化 Agent result、生成 Agent Conversation。 |
| `agent-run-grid-model.js` | 稳定 workflow step 横向运行对比。 |
| `runtime-graph-model.js` / `runtime-graph-view.js` | Run graph projection、键盘邻居、tabs 和 SVG/DOM view。 |
| `dag-layout.js` | authoring/runtime 共用的确定性 DAG layout。 |
| `graph-editor-model.js` | topology validation、undo/redo、patch preview。 |
| `workflow-version-model.js` | family、lineage、published/draft/archived 可见性。 |
| `async-resource-model.js` | loading/stale/error/empty 统一资源状态。 |
| `feedback-center-model.js` | Task-scoped toast/feedback queue。 |

### 2.4 数据刷新模式

- Session 对话和 Task workspace 使用 SSE/WebSocket snapshot 与按需 GET 混合。
- Agent run events 和 AgentDag events 支持 SSE；DAG detail 还有 bounded polling。
- Runtime Graph、Dashboard、Inbox、Registry 以 request/refresh 为主。
- `workspace-snapshot-model` 防止旧 Session、旧 Run 或低 revision snapshot 覆盖当前视图。
- Desktop Preview 是原生 `WebContentsView`，Studio 只维护任务 owner、控制栏和 mount/unmount 状态。

### 2.5 当前实现风险

- 完整 render 与局部 Task render 仍可能各自重建 action 区域，当前产品评审已发现 Activity 入口丢失风险。
- 大量 `innerHTML` 更新使 focus、scroll、expanded state 和原生 Preview overlay 协调复杂。
- `app.js` 既做 API、state、projection、DOM 和业务流程，改动 blast radius 偏大。
- 前端仍有少量 narrative/legacy 字段 fallback；新功能应优先消费 canonical projection/runtime facts。

## 3. Electron Desktop Host

### 3.1 责任

Desktop 是可信本机边界，不是第二个后端。它只负责普通 Web 无法安全完成的能力：服务生命周期、OS 凭据、文件选择与受限访问、原生确认、应用/系统信息、浏览器与 Preview surface。

### 3.2 主进程

`apps/desktop/electron/main.cjs`：

- 解析开发/打包 runtime root。
- 启动或复用 Control Plane、Gateway、Studio，并只清理自己启动的子进程。
- 创建 sandboxed BrowserWindow。
- 将 Studio API token 注入同源请求，不暴露给 renderer JavaScript。
- 创建 Workspace capability 和 project/binding。
- 处理 Preview surface、browser session、MCP stdio、Change Set apply 等 native IPC。
- 管理通知和 auto updater。

安全配置包括 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`、权限请求拒绝、popup 拒绝和导航 origin 限制。

### 3.3 Preload 契约

`apps/desktop/electron/preload.cjs` 通过 `contextBridge` 暴露命名 API，主要类别：

- runtime/status/restart/prepare workers；
- workspace select/list/read/use context/bind/authorize；
- workspace Change Set native apply；
- preview open/back/forward/reload/viewport/devtools/external/close；
- browser capability control；
- application/system diagnostics；
- credential get/set/clear；
- MCP stdio configure/test/enable；
- native confirmation和 notification。

没有 generic filesystem、generic IPC 或 arbitrary command API。

### 3.4 Host 模块

| 文件 | 核心实现 |
| --- | --- |
| `service-supervisor.cjs` | 依赖顺序启动、health probe、日志尾、复用现有服务、只关闭 owned child。 |
| `runtime-provisioner.cjs` | Desktop 侧 Worker image 准备和进度。 |
| `workspace-capability.cjs` | canonical root、relative path、realpath containment、sensitive path、读大小/数量限制。 |
| `workspace-preview.cjs` | 从绑定目录解析静态 Preview root/entry，限制 path escape。 |
| `preview-surface-host.cjs` | `WebContentsView` 生命周期、bounds、navigation、viewport、console/network capture。 |
| `browser-capability.cjs` | 独立受控 browser session 和 typed actions。 |
| `application-capability.cjs` | app/system 操作的 allowlist 与参数验证。 |
| `studio-credential-vault.cjs` | `safeStorage` 加密，拒绝 Linux `basic_text` 明文 fallback。 |
| `studio-request-auth.cjs` | 只对 Studio -> Gateway origin 注入 Bearer，不泄漏给其它请求。 |
| `notification-host.cjs` | 系统通知生命周期。 |

## 4. Mobile

### 4.1 技术和路由

- Expo 53、React Native 0.79、React 19、Expo Router。
- `apps/mobile/app/_layout.tsx` 定义导航 shell。
- `home.tsx`、`tasks/index.tsx`、`tasks/[sessionId].tsx`、`runs/index.tsx`、`runs/[runId].tsx`、`inbox.tsx`、`create.tsx`、`account.tsx` 构成主要页面。

### 4.2 核心实现

| 文件 | 责任 |
| --- | --- |
| `lib/api.ts` | Gateway client、Bearer/workspace headers、typed errors、全部移动端操作。 |
| `lib/task-thread.ts` | Session/Mission/Run/Plan/Patch/Artifact 投影为移动端 narrative、stage、work package、output。 |
| `lib/runtime-evaluation.ts` | graph、node evidence、scorecard/evaluation/trace/replay bundle。 |
| `lib/planner.ts` | validation warning 分类和摘要。 |
| `lib/schema.ts` + `components/schema-form.tsx` | template input schema 到移动表单。 |
| `components/runtime-topology.tsx` | 移动端 runtime topology 和 quality/evidence 详情。 |

### 4.3 当前能力和边界

- 支持 Task/Mission 列表、对话、计划/修订/确认、Run、干预、runtime detail 和质量检查。
- 支持传统 template create-run 流程和 Inbox 控制动作。
- Account 支持 membership 切换、成员角色和 audit chain 状态。
- 生产 IdP、secure token lifecycle、push、offline/degraded network 仍未完成。
- `tasks/[sessionId].tsx` 约 6.8k 行、`task-thread.ts` 约 4.9k 行，后续应按 stage/projection/action 拆分。

## 5. CLI

### 5.1 原则

CLI 只通过 API Gateway 工作，不直接读写 Control Plane data。配置优先级是 command line > environment > config file > default。

### 5.2 模块

| 文件 | 责任 |
| --- | --- |
| `src/index.ts` | Commander 命令注册和 exit code。 |
| `src/client.ts` | Gateway HTTP client。 |
| `src/config.ts` | base URL、token、workspace、config file 解析。 |
| `src/commands/*.ts` | 每个 operator workflow。 |
| `src/output.ts` | human/JSON/JSON-lines 输出。 |

### 5.3 命令域

- 身份与治理：`whoami`、`workspaces`、`audit`、`governance`。
- 运行：`doctor`、`run`、`supervise`、`recovery`。
- 质量与证据：`scorecard`、`eval`、`trace`、`cost-report`。
- 重建与复用：`replay`、`replay-plan`、`rerun`、`failure-replay`。
- Mission projection：`mission-materializer`。

Exit code 区分业务失败、配置错误、API/ready/drift 错误和 timeout/interruption。

## 6. API Gateway

### 6.1 核心实现

`services/api-gateway/src/app.ts` 是一个轻量 BFF：

- 用 method + regex `PROXY_RULES` 明确公开路由。
- 解析 Bearer 身份和选中 Workspace。
- 生成 `x-my-mate-auth-context` 与 HMAC signature。
- 只转发必要 headers；Idempotency-Key 也只允许给特定 retry-safe endpoint。
- 普通请求使用 bounded timeout；conversation message、schedule run、proposal confirm 放宽到 10 分钟。
- SSE 请求透传 `Last-Event-ID` 和 streaming body。
- 未列入 allowlist 的 Control Plane route 返回 Gateway 404。

`conversation-websocket-proxy.ts` 单独代理 Conversation WebSocket，保持鉴权上下文和 client/desktop capability message 路由。

### 6.2 身份配置

`services/api-gateway/src/identity.ts` 和 `config.ts`：

- development fallback 与显式 identities JSON；
- principal、membership、selected workspace；
- internal secret 必须与 Control Plane 一致；
- Gateway API key 可作为简单部署边界，但 Workspace/RBAC 仍由签名身份表达。

## 7. Control Plane

### 7.1 Composition Root

`services/control-plane/src/app.ts` 约 22.2k 行，注册当前 299 个 Express method/path 路由，并组合所有 store/service。

请求进入顺序：

1. JSON body limit 12 MiB。
2. runtime memory pressure 对 heavy start admission control。
3. internal route 分流。
4. 签名身份验证和 request context。
5. permission 解析与 RBAC。
6. mutation/denial audit。
7. workspace-scoped resource existence 防枚举。
8. domain handler 和 structured error。

`services/control-plane/src/server.ts` 负责真正的 production runtime：

- data directory lease；
- Plugin Host/MCP 初始化；
- RuntimeWorkerHub、DockerWorkerProvisioner、WorkerRuntimeDispatcher；
- Conversation WebSocket Hub；
- startup recovery；
- AgentDag supervisor、timeout recovery、memory maintenance、schedule 扫描 watchdog；
- graceful shutdown。

### 7.2 Conversation 与 Task Workspace

| 模块 | 核心实现 |
| --- | --- |
| `session-store.ts` / `session-message-store.ts` | Session 生命周期和消息分页。 |
| `conversation-websocket.ts` | 双向流、desktop capability request、断线恢复。 |
| `conversation-provider.ts` | Provider request/stream、tool loop、usage、retry/context pressure。 |
| `conversation-tools.ts` | 核心工具定义与执行，接入 DAG、Memory、Workspace、Artifact、Capability。 |
| `conversation-action-store.ts` | 每次工具调用的 pending/running/approval/completed/failed 事实。 |
| `conversation-turn-lease-store.ts` | turn lease、renew、fence、防并发 Continue。 |
| `conversation-event-store.ts` | ordered event log、hot/cold retention。 |
| `conversation-intent-router.ts` | conversation/memory/task intent 统一路由。 |
| `conversation-intent-intelligence.ts` | 可选 model-assisted refinement。 |
| `task-workspace-projection.ts` | 聚合 Agent delegation、Guide、Browser、Change Set 等 Task 视图。 |
| `mission-materializer.ts` | evented Mission read model、checkpoint、rebuild、digest verify。 |
| `mission-workspace.ts` | 直接 canonical store 到 Mission workspace projection。 |
| `mission-ui-planner.ts` | 只使用注册 component id 的版本化 UI Plan。 |

### 7.3 规划与统一 Proposal

| 模块 | 核心实现 |
| --- | --- |
| `planner/registry.ts` | PlannerProvider registry 和 active provider。 |
| `planner/rule-based.ts` | deterministic template ranking、candidate plan、DAG draft。 |
| `planner/local-semantic.ts` | 中英 domain cues 语义 rerank。 |
| `planner/llm-claude.ts` | Claude tool-use 选择 template；其它 planning 回退 rule-based。 |
| `planner/node-contract.ts` | 节点 input/output/role contract normalization。 |
| `orchestration-policy.ts` | direct/template/dynamic/manual shape decision。 |
| `orchestration-fact-store.ts` | Mission revision、interview、decision、capability plan 等 durable facts。 |
| `dag-proposal-store.ts` | Proposal 生命周期、assignment、capability refresh、compiled id。 |
| `orchestration-protocol.ts` | Workflow/Planner graph -> DagDefinition；全图校验；Proposal -> AgentDag。 |
| `dag-intent-topology.ts` | 显式 DAG intent 和 topology conformity。 |
| `agent-capability-resolver.ts` | Agent/Skill/tool/model/workspace capability resolution。 |
| `permission-intent.ts` | 用户意图到 permission ceiling。 |

### 7.4 Native Agent Runtime

| 模块 | 核心实现 |
| --- | --- |
| `agent-runtime-store.ts` | AgentDefinition/version、BindingSnapshot、AgentRun、model deployment。 |
| `agent-orchestration-store.ts` | AgentDag、AgentTask、Gate、message、result、team。 |
| `agent-dag-runner.ts` | ready-node 选择、Agent/Reviewer/Human Gate、state mapping、routing、budget、retry、aggregation。 |
| `agent-dag-supervisor.ts` | 后台推进 accepted/running/retryable DAG。 |
| `agent-dag-lease-store.ts` | runner lease 与 fencing。 |
| `agent-dag-event-store.ts` | DAG ordered events 和 route events。 |
| `agent-run-event-store.ts` | Agent turn/activity stream。 |
| `agent-dag-evidence-view.ts` | node evidence projection。 |
| `agent-dag-grid-view.ts` | workflow stable-step run compare projection。 |
| `agent-dag-state-edit-store.ts` | 运行状态 edit proposal/apply/reject/fork。 |
| `agent-role-policy.ts` | role 到通用 entry/outcome policy；不依赖 Agent 名称。 |
| `agent-reviewer-contract.ts` | reviewer structured verdict。 |

AgentDag 支持 Agent、Reviewer、Human Gate；`condition`、join、state output reducer 等语义在 canonical DagDefinition/Runner 中完成。任意 runtime cycle 仍被禁止，返工通过 bounded retry、新 Proposal revision 或 child DAG 表达。

### 7.5 Workflow Run Runtime

| 模块 | 核心实现 |
| --- | --- |
| `template-store.ts` | draft/publish/archive/derive/new version/lineage。 |
| `run-plan-compiler.ts` | Template + inputs + Agent registry -> frozen compiled nodes。 |
| `run-bundle-writer.ts` | 原子持久化 Run、route、initial/effective plan、NodeRuns。 |
| `node-scheduler.ts` | materialize initial nodes、frontier、dependency unlock。 |
| `runtime/runtime-engine.ts` | worker event/report reducer、edge condition、handoff、completion、failure route、queue。 |
| `runtime/edge-condition.ts` | bounded declarative AST，无任意脚本。 |
| `runtime/dynamic-fanout.ts` | runtime fanout。 |
| `control-actions.ts` | pause/resume/cancel/retry/skip。 |
| `runtime-graph.ts` | graph/status/edge decision projection。 |

### 7.6 Worker Manager 与恢复

| 模块 | 核心实现 |
| --- | --- |
| `runtime-worker-hub.ts` | WS register/heartbeat/dispatch/control/event/evidence、stale sweep。 |
| `worker-runtime-dispatcher.ts` | queue、capacity、provision、ACK、control、report。 |
| `node-provisioner.ts` | Local/Deferred/Docker provisioner、容器资源限制、cleanup/reconcile。 |
| `runtime/runtime-job-store.ts` | Job 事实。 |
| `runtime/worker-lease-store.ts` | lease/fencing。 |
| `runtime/runtime-recovery.ts` | startup state recovery。 |
| `runtime/runtime-recovery-service.ts` | deadline scan、compensation、failure replay resume。 |
| `runtime/runtime-compensation-store.ts` | timeout/cleanup compensation。 |
| `runtime/execution-replay-store.ts` | failed-node frozen identity replay。 |
| `runtime/supervision-projector.ts` | runtime supervision projection。 |

### 7.7 Workspace 与文件交付

| 模块 | 核心实现 |
| --- | --- |
| `local-project-store.ts` | Desktop project registry 和 capability match。 |
| `workspace-binding-store.ts` | Session -> Desktop folder capability，公开投影隐藏 root。 |
| `task-workspace-store.ts` | Task 到 project/binding/output path。 |
| `runtime/workspace-context-snapshot.ts` | 16 files、256 KiB/file、1 MiB total、SHA-256 snapshot。 |
| `runtime/run-workspace.ts` | Run-scoped project copy、单写 lane、过滤敏感/cache/VCS/symlink。 |
| `runtime/workspace-change-set.ts` | baseline diff、pending review、hash revalidation、transactional apply/rollback。 |
| `workspace-scope-policy.ts` | relative path/glob/access policy。 |
| `conversation-coding-workspace.ts` | Conversation coding transaction finalization。 |
| `durable-artifact-publisher.ts` | Task artifact staging、versioning、download/preview path。 |

### 7.8 Provider、Capability、Plugin、MCP 和 Skill

| 模块 | 核心实现 |
| --- | --- |
| `provider-connection-store.ts` | connection lifecycle、models、protocol、status。 |
| `provider-secret-store.ts` | workspace-scoped encrypted provider secret。 |
| `provider-fetch.ts` | Provider request、transient retry、bounded errors。 |
| `capability-registry.ts` | typed capability registry 和 execution contract。 |
| `plugin-host.ts` / `bundled-plugins.ts` | discovery、manifest validate、enable/disable、in-process trusted plugin。 |
| `web-network.ts` / `web-capabilities.ts` | public DNS pinning、redirect/SSRF 防护、search/fetch。 |
| `mcp-host.ts` | stdio/streamable-http client、tool discovery/normalize/invoke。 |
| `mcp-secret-store.ts` | MCP AES-256-GCM secret。 |
| `skill-host.ts` | package discovery、instruction load、activation、invocation。 |
| `skill-platform-store.ts` | profile、lockfile、catalog source、version、evaluation/observability。 |
| `skill-marketplace.ts` | quarantine、digest/signature、permission delta。 |
| `skill-script-runner.ts` | approved Docker-only declared script。 |

### 7.9 Memory

| 子域 | 核心文件 | 实现 |
| --- | --- | --- |
| canonical records | `memory-store.ts` | CRUD、version、soft delete/restore、candidate commit。 |
| policy/tools | `memory-policy.ts`、`memory-capabilities.ts` | autonomy/risk/sensitivity 决策。 |
| extraction/review | `memory-background-review.ts`、`memory-intelligence.ts` | turn extraction、model-assisted candidate。 |
| frozen context | `memory-snapshot-store.ts`、`memory-activation-store.ts` | Session snapshot、turn context ledger、overlay、feedback。 |
| retrieval | `memory-retrieval-index.ts`、`memory-embedding-provider.ts` | lexical/semantic hybrid、SQLite helper、fallback diagnostics。 |
| session recall | `session-recall-store.ts` | 历史 Session 搜索。 |
| knowledge graph | `memory-knowledge-provider.ts` | optional MemPalace provider。 |
| lifecycle | `memory-lifecycle.ts`、`memory-tier-store.ts` | maintenance、tier、expiry。 |
| recommendation | `memory-recommendation.ts` | proactive reusable memory explanation。 |
| onboarding | `memory-onboarding-store.ts` | guided preferences/conventions。 |
| security/ops | `memory-encryption.ts`、`memory-operations.ts` | envelope encryption、rotation、integrity、retention、backup/restore、purge。 |
| collaboration | `memory-sharing-store.ts`、`memory-external-sync.ts` | collection/share/conflict/external ingest/sync。 |

### 7.10 Artifact、Schedule、Notification、Autopilot

- `artifact-worker-runner.ts`：生成一次性 Docker command，input read-only、output only、network none、read-only FS、drop capabilities、digest/magic/ZIP structure 校验。
- `artifact-store.ts` 与 `durable-artifact-publisher.ts`：runtime artifact 和 Session deliverable 发布。
- `user-schedule-store.ts`：once/interval/cron schedule 和 run history。
- `user-schedule-runner.ts`：due scan、并发保护、创建或恢复 Task。
- `notification-projector.ts`：从 approvals/human input/runtime 等 materialize attention notification。
- `proactive-supervisor.ts`：配置、gate、stalled/failed、quality gap、autopilot handoff alert。
- `autopilot-store.ts` 和 `app.ts` 内 controller tick：有限 iteration/runtime 的任务推进，不绕过决策和权限 gate。

### 7.11 质量、观测和诊断

| 模块 | 实现 |
| --- | --- |
| `dashboard-summary.ts` | 运行健康、状态、成本、热点、同比窗口。 |
| `observability-run-index.ts` | 增量 run metrics 索引。 |
| `evaluation/scorecard-engine.ts` | persisted `pipeline-v1` checks。 |
| `evaluation/evaluation-engine.ts` | pipeline/contract/evidence/usage/quality 多维 verdict。 |
| `evaluation/evaluators/*` | none/deterministic/model judge。 |
| `evaluation/trace-projector.ts` | run/node/job/model/tool/handoff/artifact/control trace tree。 |
| `evaluation/replay-engine.ts` | 从事件重建状态并 diff canonical projection。 |
| `evaluation/replay-plan-engine.ts` | 非执行性的改进计划。 |
| `evaluation/rerun-service.ts` | 从 frozen effective plan 创建 linked new Run。 |
| `diagnostics/doctor-service.ts` | quick/docker/model 分层 readiness。 |
| `runtime-memory-monitor.ts` | heap pressure 和 heavy-start admission。 |

### 7.12 身份、治理和存储

- `request-security.ts`：AsyncLocalStorage request context、RBAC、route permission map。
- `workspace-store.ts`：Workspace 和 member lifecycle。
- `audit-store.ts`：per-workspace hash-chained audit。
- `governance-store.ts`：advisory/enforced policy、frozen payload、approval、baseline digest conflict-safe apply。
- `storage-backend.ts`：file-json 和 SQLite record backend、batch transaction、migration。
- `storage-snapshot.ts`：JSON-only export/import，拒绝 absolute/traversal/runtime lease。
- `data-directory-lease.ts`：单 Control Plane owner lock 和 stale detection。

## 8. Runtime Worker

### 8.1 进程与协议

- `daemon.ts` 启动 HTTP server；配置 Manager URL/token 后同时建立 WebSocket client。
- `server.ts` 暴露 `/health` 和 `POST /api/runtime-worker/jobs/run`，用于独立/本地模式。
- `manager-client.ts` 处理 register、heartbeat、dispatch、ACK、cancel/resume、event/evidence 和 release。
- 每个 Worker 当前只接受一个 active Job，重复 Job 用 completed set 去重，busy/unsupported 明确 ACK。

### 8.2 Job 执行

`worker-runtime.ts`：

1. 创建 scoped workspace。
2. 校验并 materialize workspace context。
3. 准备 artifact output directory。
4. 根据 `agent_runtime` 选择 Harness。
5. 将 Harness evidence 归一化并按 sequence 上报。
6. 收集 artifact、生成 report 和 handoff。
7. commit scoped workspace 或安全清理。

### 8.3 Harness 与 Provider Adapter

| Runtime | 默认实现 | 兼容实现 |
| --- | --- | --- |
| `local` | deterministic local harness | 无外部 Provider。 |
| `codex` | Codex app-server JSON-RPC | 配置 command mode。 |
| `claude-sdk` | Claude Agent SDK | 配置 command mode。 |
| `glm` | Claude Agent SDK 兼容 Anthropic endpoint | 配置 command mode。 |
| `kimi` | configured command stream + Kimi adapter | 需要 Worker image 内命令。 |

Provider adapter 把 native stream 统一为 prompt/model_turn/model_text/thinking/tool_call/tool_result/usage/error 等 Evidence V2。无法识别的 command 输出使用 synthetic result，并把 usage 标为 unavailable，而不是伪造 token。

## 9. Artifact Worker

### 9.1 支持格式

- PDF：PyMuPDF/reportlab 风格生成、文字提取、字体和页面渲染验证。
- DOCX：python-docx 生成、OpenXML 结构检查、预览转 PDF。
- PPTX：python-pptx 生成、slide text 提取、预览转 PDF。
- XLSX：openpyxl 生成、sheet/cell 检查、预览转 PDF。
- 已支持格式之间可通过 LibreOffice 转换。

### 9.2 安全和完成条件

- image 必须已存在，`--pull never`。
- `--read-only --network none --cap-drop ALL --no-new-privileges`。
- input mount read-only，output 是唯一 writable mount。
- 2 GiB memory、2 CPUs、256 pids、bounded tmpfs。
- manifest、文件名、路径 containment、size、SHA-256、magic、Office ZIP members 均复验。
- 临时目录在 `finally` 清理。

## 10. Shared Types、Schemas 和 OpenAPI

### 10.1 Shared Types

- `runtime-protocol.ts`：Manager/Worker message、Job、event、evidence、handoff、control。
- `identity.ts`：principal、workspace membership、role/permission、audit DTO。
- `control-plane.ts`：从 OpenAPI 生成的 typed client facade。
- `domain-lifecycle.ts`：Session/Run/Node/Approval/HumanInput 到统一执行生命周期投影。
- `workspace-path-scope.ts`：跨 Desktop/Control Plane/Worker 的相对路径策略。

### 10.2 JSON Schema

当前 33 个 Schema 覆盖 common、conversation、agent、orchestration、workflow、runtime 和 evaluation。核心 Store 在写入前使用 AJV validation；OpenAPI DTO 不替代持久化 schema。

### 10.3 生成链

`openapi/control-plane.openapi.yaml` -> `packages/shared-types/scripts/generate-control-plane.mjs` -> `packages/shared-types/src/generated/control-plane.ts`。

`npm run check:generated` 会阻止 OpenAPI 与 generated types 漂移。

## 11. Bundled Plugins 和 Skills

### 11.1 Plugins

| Plugin | Runtime | Capabilities |
| --- | --- | --- |
| `browser.core` | browser | navigate/snapshot/click/type/back/reload/screenshot/console/network/viewport/close。 |
| `web.core` | control-plane | web_search、web_fetch。 |
| `memory.core` | control-plane | memory_search、session_recall、remember、forget。 |
| `skills.core` | control-plane | skill_search、skill_load、skill_resource_read。 |
| `skills.worker` | worker | skill_script_run。 |

### 11.2 Bundled Skills

当前 20 个：

- Artifact：artifact-code/document/pdf/presentation/spreadsheet/transform、diagram-authoring。
- Research：web-research、arxiv-research、web-tools-guide、social-competitive-research。
- Coding：repository-inspection、coding-plan、code-review、systematic-debugging、test-driven-development。
- Content：copy-humanizer、content-compliance-check。
- Host/Integration：desktop-diagnostics、github-workflow。

Activation 有 auto、advisory、explicit_only；risk 使用 T0-T2。只有 `artifact-code` 当前声明 bundled script，仍必须通过 `skills.worker` Docker boundary。

## 12. Scripts 和发布工具

| 类别 | 代表脚本 |
| --- | --- |
| 聚合验证 | `run-verification.mjs`、`generate-verification-report.mjs`。 |
| Runtime image | build/verify/SBOM/scan/local-smoke/docker-smoke/recovery-smoke/agent-harness-smoke。 |
| Artifact image | build + smoke。 |
| 长任务 | stress/live/million-token/2m-DAG/endurance/Kimi soak/fault matrix。 |
| Desktop | prepare runtime、release verify、resilience matrix、hash。 |
| Studio visual | browser、conversation、workflow、runtime graph、Desktop E2E。 |
| Evidence | live acceptance、verification evidence index。 |

## 13. 模块化优先级

不改变业务语义的前提下，当前最值得拆分的边界：

1. Studio `app.js`：API client、Task shell、Conversation、Proposal、Agent Activity、Registry、Memory、Settings。
2. Control Plane `app.ts`：route registrar 按 domain 拆分，service composition 保留一个 root。
3. Control Plane `types.ts`：迁移到 domain-specific type modules，generated/public DTO 与 internal records 分离。
4. Mobile Task screen/projection：按 briefing/plan/execution/thread 和 action controller 拆分。
5. Desktop `main.cjs`：IPC registration 与 app lifecycle 分离，继续保持 named capability API。

这些拆分应以现有回归和 E2E 为保护，不应顺便重写状态机或创造新的事实源。
