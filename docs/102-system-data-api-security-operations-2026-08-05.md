# My Mate 数据、API、安全与运维架构

日期：2026-08-05  
范围：持久化、接口边界、身份权限、密钥与本机安全、服务启动恢复、测试和发布。

## 1. 数据架构总则

- Control Plane 是业务事实源。
- UI projection、Mission materializer、Dashboard、Runtime Graph 都是读模型，不反向覆盖 canonical record。
- 运行时关键配置使用 snapshot/pinned identity，避免配置漂移。
- 事件、状态、证据和制品分开持久化，分别服务恢复、审计和用户交付。
- 所有业务数据都应带 Workspace ownership；请求上下文决定可见性，客户端提交的 workspace 字段不能扩大权限。

## 2. 存储 Backend

### 2.1 统一接口

`services/control-plane/src/storage-backend.ts` 提供：

- ensure directory；
- exists；
- list directories/files/page；
- read/write/remove JSON；
- atomic batch transaction；
- backend injection for tests。

Store 模块仍以“目录 + JSON record”语义编程，因此可在不重写领域 Store 的情况下切换物理 backend。

### 2.2 File JSON

当前默认 `MY_MATE_STORAGE_BACKEND=file-json`：

- 每个 record 一个 JSON 文件。
- 写入先写临时文件，再 rename；Windows rename 有 retry。
- batch transaction 创建 prepared journal，失败时按 snapshot 逆序恢复。
- startup 清理/恢复未完成 journal。
- 优点是可检查、开发简单；缺点是大量小文件、目录扫描和大规模 materializer/event 数据成本高。

### 2.3 SQLite JSON Records

`MY_MATE_STORAGE_BACKEND=sqlite`：

- `json_records(path, parent_path, name, json_text)` 保留相同逻辑路径。
- parent/name index 支持目录和分页读取。
- batch mutation 使用数据库 transaction。
- 默认 DB：`<data-dir>/_storage/control-plane.sqlite3`，可由 `MY_MATE_SQLITE_PATH` 覆盖。
- helper 可使用 Python sqlite3 或 Node 22 `node:sqlite`。
- `MY_MATE_STORAGE_AUTO_MIGRATE=true` 可迁移物理 file-json，并生成 manifest/可选 backup。

注意：仓库状态文档称 SQLite production seam 已完成，但配置代码的默认值仍是 `file-json`。环境文档必须写实际部署选择，不能笼统写“系统默认 SQLite”。

### 2.4 Snapshot 和 Directory Lease

- `storage-snapshot.ts` 只导入/导出 data-dir 内的 JSON record。
- 拒绝 absolute path、traversal、非 JSON 和 runtime lease 文件。
- `data-directory-lease.ts` 用 `.control-plane.lock/owner.json` 防止两个 Control Plane 同时写同一 data dir。
- stale owner 可检测；端口/PID/started_at 用于错误诊断。

## 3. 领域数据分类

### 3.1 Workspace、身份和治理

| Record | 作用 |
| --- | --- |
| workspace | tenant root。 |
| workspace member | principal、role、status。 |
| audit event | mutation/denial hash chain。 |
| governance policy/change | advisory/enforced、review/apply、baseline digest。 |

### 3.2 Conversation/Task/Mission

| Record | 作用 |
| --- | --- |
| session | Task 容器、autonomy、visibility、metadata。 |
| session message | user/orchestrator/system 消息和结构化 content。 |
| conversation event | ordered turn/tool/runtime event log，支持 hot/cold retention。 |
| conversation action | tool call 生命周期、risk、approval、result。 |
| conversation turn lease | 防并发 turn 和恢复 fencing。 |
| attachment | 用户上传或 Desktop context snapshot。 |
| task checkpoint | 长任务阶段、continuation、budget/runtime。 |
| Mission facts | spec revision、delta、interview、decision、capability plan。 |
| materializer event/checkpoint/projection | Mission 增量读模型和重建。 |

### 3.3 Agent 与编排

| Record | 作用 |
| --- | --- |
| AgentDefinition/version | reusable Agent authoring。 |
| AgentBindingSnapshot | exact model/tool/skill/memory/workspace policy。 |
| DagProposal/DagDefinition | reviewed plan 和 revision。 |
| AgentDag/Task/Run | pinned native runtime state。 |
| AgentDag event/message/result/gate/lease/state edit | 执行、路由、人工决策、恢复和审计。 |

### 3.4 Workflow Runtime

| Record | 作用 |
| --- | --- |
| template | versioned draft/published/archived Workflow。 |
| RunRoute | route identity、source Session/Template。 |
| RunPlan | initial/effective frozen compiled plan。 |
| Run/NodeRun/Event | execution aggregate 和 lifecycle。 |
| RuntimeJob/Worker/Lease/EventCursor/Reconciliation | Worker control plane。 |
| Handoff/Artifact/Evidence | node output 和 provider/tool trace。 |
| Compensation/ExecutionReplay | timeout、cleanup 和 failed-node replay。 |

### 3.5 Workspace 与交付

| Record | 作用 |
| --- | --- |
| local project | Desktop canonical folder registration。 |
| workspace binding | Session 与 opaque Desktop capability。 |
| task workspace | Task -> project/binding/output path。 |
| run workspace | source baseline、sandbox path、lifecycle。 |
| workspace change set | added/modified/deleted、hash、status、resolver。 |
| workspace file projection | Task 级文件历史。 |
| browser preview | Task owner、origin、entry、viewport、console/network counters。 |

### 3.6 Memory、Skill 和运营

- Memory：canonical、candidate、snapshot、turn context、overlay、feedback、review、tier、settings、backup、collection/share/conflict/source/sync。
- Skill：package、invocation、Workspace profile/lockfile、source、version、evaluation、observability。
- Provider/MCP：connection、definition、encrypted secret、server record。
- 运营：schedule/run、notification、supervision alert、autopilot controller、scorecard、evaluation、replay、snapshot、observability index。

## 4. 当前数据目录观察

当前工作树的 `services/control-plane/data` 是长期开发和 E2E 累积数据，不是可直接复制的 production seed。观察到：

- 数十个领域 record 目录；
- `mission-materializer-events` 超过一万条、约 606 MiB；
- materializer checkpoints/projections 合计约 225 MiB；
- conversation events 超过一万条、约 20 MiB；
- session recall journal/index 约 14 MiB；
- 大量 Agent binding/capability/event 测试记录。

这说明：

1. materializer/event retention 和 compaction 是实际容量问题，不是理论问题。
2. repo 内 data 只能作为本机状态/证据，不能纳入 release runtime payload。
3. 备份、迁移和清理必须基于 Store/retention API，不能手工删单个关联目录。
4. 生产部署应明确选择 SQLite、备份策略和 data dir，不应使用仓库默认开发目录。

## 5. API 架构

### 5.1 接口层级

| 层级 | 前缀/协议 | 访问者 | 说明 |
| --- | --- | --- | --- |
| public REST | `/api/*` via Gateway | Studio/Mobile/CLI | allowlist + identity + RBAC。 |
| public SSE | Session/Agent event stream | Studio | Last-Event-ID recovery。 |
| Conversation WS | Gateway WS proxy | Studio/Desktop | streamed turn 和 Desktop capability request。 |
| Desktop internal | `/api/internal/desktop/*` | Electron main | Desktop bridge Bearer，Gateway 不公开。 |
| Runtime internal | `/api/internal/runtime/*` | Worker/adapter | runtime report token/protocol。 |
| Worker Manager WS | Control Plane HTTP server upgrade | Runtime Worker | register/heartbeat/job/control/evidence。 |
| Worker HTTP | `/health`、`/api/runtime-worker/jobs/run` | smoke/local operator | 独立模式。 |

### 5.2 Control Plane 路由规模

当前 `app.ts` 静态注册 299 个 method/path 组合。按一级 API domain：

| Domain | 路由数 | 主要能力 |
| --- | ---: | --- |
| sessions | 56 | Task、message、plan、proposal、artifact、memory、checkpoint、stream、autopilot。 |
| runs | 34 | create/detail/graph/runtime/actions/quality/trace/replay/recovery/artifact。 |
| registry | 24 | provider/MCP/skills/plugins/capabilities。 |
| skill-host | 20 | package/profile/lockfile/source/marketplace/evaluation/invocation。 |
| agent-dags | 19 | graph/task/run/gate/event/evidence/state edit/fork/retry/cancel。 |
| internal | 15 | Desktop、Runtime、ops。 |
| templates | 10 | CRUD-ish lifecycle、test、lineage、derive/version。 |
| memories | 9 | canonical CRUD/export/import/purge。 |
| governance | 8 | policy/change/propose/review/apply。 |
| agents | 7 | catalog/definition/bind/disable/migration telemetry。 |
| missions | 6 | list/detail/materializer/rebuild/verify/orchestration state。 |
| schedules | 6 | create/update/delete/history/run-now。 |
| 其它 | 85 | mobile、memory 子域、workspace、approval、human input、notification、dashboard、diagnostics、supervision。 |

这个计数是当前源码实现，不代表全部都应公开。Gateway 只代理明确列入 `PROXY_RULES` 的 method/path。

### 5.3 主要公开 API 域

| API 域 | 代表 Endpoint |
| --- | --- |
| Identity | `GET /api/auth/me`、workspace/member、audit。 |
| Task/Mission | sessions、messages、missions、compare、attachments、stream。 |
| Planning | planner template-selection/dag-draft/candidate-plan；Session plan/revise/confirm；DAG Proposal。 |
| Agent | agents、agent-runs、agent-dags、gates、state-edits。 |
| Workflow | templates、lineage、publish/archive/derive/new-version。 |
| Runtime | runs、graph、runtime、events、actions、recovery、workspace-change-sets。 |
| Decisions | approvals、human-inputs、notifications、supervision。 |
| Quality | scorecards、evaluations、trace、replays、replay-plans、reruns。 |
| Memory | settings、records、candidate、snapshot、retrieval、overlay、recommendation、onboarding、sharing/sync、operations。 |
| Registry | Provider Connections、MCP、Skills、Plugins、Capabilities、Governance。 |
| Operations | dashboard、doctor、schedules、mobile projections。 |

### 5.4 OpenAPI 和生成类型

- `openapi/control-plane.openapi.yaml` 是公开 typed contract 的源。
- `packages/shared-types/src/generated/control-plane.ts` 由脚本生成，禁止手工编辑。
- OpenAPI 当前覆盖主公开 API，不覆盖全部 299 个实现 route，尤其 internal/compatibility/部分 read model route。
- Gateway allowlist、OpenAPI 和 Control Plane route 三者必须在功能交付时一起检查；任何一个缺失都会形成“后端有、客户端到不了”或“契约声明但未暴露”。

### 5.5 幂等和并发

当前显式 Idempotency-Key 重点用于：

- Run rerun；
- failed-node recovery replay；
- Session bulk archive；
- Workspace Change Set apply 的内部实现支持，但 Desktop 当前稳定键串联仍是 P0 门禁。

其它并发边界：

- ConversationTurnLease 防重复 Continue。
- AgentDag lease/fence 防多个 supervisor 执行同一 DAG。
- Worker lease 和 ACK/event idempotency 防重复 dispatch/report。
- schedule scan 和 watchdog 有 in-process running guard。
- governance apply 用 baseline digest 防 lost update。

## 6. 身份、RBAC 和租户隔离

### 6.1 信任链

```text
Bearer token
 -> API Gateway identity record
 -> principal + memberships
 -> selected Workspace
 -> HMAC signed auth context
 -> Control Plane signature verification
 -> persistent membership reconciliation
 -> request-scoped AsyncLocalStorage context
 -> RBAC permission
 -> workspace-scoped Store access
 -> hash-chain audit
```

### 6.2 角色与权限

角色定义在 `packages/shared-types/src/identity.ts`，Control Plane 通过 `requiredPermission(req)` 将 method/path 映射到权限。关键原则：

- role 不是 UI decoration；后端逐请求强制。
- resource existence 检查在 request workspace 内执行，避免跨 tenant 枚举。
- 所有 mutation 和所有 denied/error request 写 audit。
- public actor id 取签名 principal；body `requested_by` 只在 development identity fallback 使用。

### 6.3 Audit

- 每个 Workspace 独立 hash chain。
- event 包含 actor、permission、method、path、resource、outcome、status、request id 和 metadata。
- Account/Studio/CLI 可验证 chain。
- Registry governance 审核记录补充业务级 review/apply 证据。

## 7. Secret 和 Credential 边界

| Secret | 存储/传输边界 |
| --- | --- |
| Studio API token | Desktop 使用 Electron `safeStorage`；browser dev 用 localStorage。 |
| Internal auth secret | Gateway 和 Control Plane env，共享但不返回客户端。 |
| Desktop bridge token | 每安装实例/运行环境，Electron internal API Bearer。 |
| Provider managed key | Control Plane encrypted provider secret store。 |
| Provider env credential | 只保存 env name，Worker 注入值，API 不返回值。 |
| MCP secret/header | AES-256-GCM，header 必须 `${ENV_NAME}`/secret reference。 |
| Memory private key | envelope encryption/key records，支持 rotation 和 crypto erasure。 |
| Runtime Worker token | Control Plane runtime state，容器注册使用。 |

禁止事项：

- Provider/MCP key 不进入 AgentBindingSnapshot、RunPlan、Evidence、log 或 API response。
- Docker command args 不嵌入 secret value；使用 allowlisted passthrough env。
- Studio renderer 不获得 raw Desktop bridge token 或 arbitrary IPC。
- 当前仓库 `data/provider-connections` 等运行数据不能作为文档示例复制到外部。

## 8. 本机文件和 Desktop 安全

### 8.1 Renderer

- sandbox、context isolation、no Node integration。
- deny permission request、deny popup、restrict navigation。
- preload 只暴露 named typed capability。
- IPC handler 验证 sender origin。

### 8.2 Path

- 用户先用 native picker 选择 root。
- capability id 不可猜测。
- relative input 拒绝空、NUL、absolute、device 和 traversal。
- `realpath` 后验证仍在 canonical root。
- 阻止 common credentials/private keys。
- list/read 有 entry 和 byte limits。

### 8.3 Preview

- Preview 注册 allowed origin/root/entry 和 workspace capability digest。
- Task ownership 由 Control Plane projection 决定。
- native surface 在 modal、drawer、Task switch 时 unmount，防止盖住 renderer UI。
- stale/crashed 需要显式 reopen。
- console/network failure 有 bounded capture。

## 9. 网络、MCP、Plugin 和 Tool 安全

### 9.1 Public Web

- 只允许 HTTP/HTTPS。
- DNS resolve 后拒绝 localhost、private、reserved、multicast、documentation、non-routable address。
- 每次 redirect 重新检查并 pin origin。
- response 大小、字符、content type 和 timeout 有界。
- fetched content 标为 untrusted，不获得 tool authority。

### 9.2 MCP

- stdio executable/args 拒绝 shell、inline code、operator、persistence-shaped 参数。
- stdio save/test/enable 只经 Desktop internal route。
- streamable HTTP 使用与 web fetch 同类 public network policy。
- dynamic tool schema 归一化；tool name workspace/server scoped。
- unknown annotation 默认 T2，destructive T3，read-only T1。
- binary blocks 计数但不直接注入模型；text/structured result 有界。

### 9.3 Plugin

- bundled 可 default enabled；data/custom plugin 默认 disabled。
- plugin directory 不允许 symlink；entrypoint 必须位于 package 内。
- duplicate/core capability override 被拒绝。
- in-process Control Plane plugin 视为 trusted code；更强隔离应使用 worker/browser/mcp executor。

### 9.4 Tool 风险

| Risk | 典型含义 | 默认处理 |
| --- | --- | --- |
| T0 | 纯读/内部确定性 | schema + permission 后执行。 |
| T1 | 外部只读或低风险 | policy 允许后执行并审计。 |
| T2 | 写入/外部 mutation | durable Action + one-time approval。 |
| T3 | 删除/merge/高风险 | 强制显式批准，更严格 policy。 |

## 10. Worker 和 Artifact Sandbox 安全

### 10.1 Runtime Worker

- image 必须 versioned/tagged 或 digest；mutable tag 需要显式本地 override。
- Docker resource limit：CPU、memory、pids、queue、timeout。
- Run-scoped workspace，源 project 不 bind mount。
- context 文件 hash/size/path 全量验证。
- artifact 只从声明 output path 收集。
- Worker register 带 build provenance；Hub 校验 token/expected worker/lease。

### 10.2 Artifact Worker

- `network none`、read-only root、drop all capabilities、no new privileges。
- input read-only，output 单独 mount。
- 文件 leaf/path/size/digest/magic/OpenXML structure/preview 全部由 Control Plane 二次验证。
- Worker structured failure 不暴露 private stdout。

## 11. 默认端口与启动模式

### 11.1 独立开发

| 组件 | 默认端口 | 命令 |
| --- | ---: | --- |
| Control Plane | 4010 | `npm --prefix services/control-plane run dev` |
| API Gateway | 4030 | `npm --prefix services/api-gateway run dev` |
| Studio | 5174 | `npm --prefix apps/studio run dev` |
| Runtime Worker HTTP | 4040 | `npm --prefix services/runtime-worker run dev` |
| Mobile Metro | Expo 默认 | `npm --prefix apps/mobile run dev` |

启动顺序建议：Shared Types build -> Control Plane -> Gateway -> Studio/Mobile；Docker runtime 由 Control Plane provisioner 按 Job 启动。

### 11.2 Electron

Desktop supervisor 默认：

- Control Plane `127.0.0.1:6372`
- Gateway `127.0.0.1:6373`
- Studio `127.0.0.1:6374`

窗口只在三个服务 health 通过后创建；已有健康服务可以复用。关闭 Desktop 只终止它自己启动的 child process。

## 12. 关键配置

### 12.1 Core

- `MY_MATE_DATA_DIR`
- `MY_MATE_STORAGE_BACKEND=file-json|sqlite`
- `MY_MATE_SQLITE_PATH`
- `MY_MATE_INTERNAL_AUTH_SECRET`
- `MY_MATE_API_GATEWAY_IDENTITIES_JSON`
- `MY_MATE_CONTROL_PLANE_BASE_URL`
- `MY_MATE_API_GATEWAY_BASE_URL`

### 12.2 Runtime

- `MY_MATE_RUNTIME_DISPATCHER`，默认 `docker-worker`
- `MY_MATE_RUNTIME_WORKER_IMAGE`
- `MY_MATE_ARTIFACT_WORKER_IMAGE`
- `MY_MATE_RUNTIME_DOCKER_BIN`
- `MY_MATE_RUNTIME_WORKER_MAX_CONCURRENT`，默认 4
- `MY_MATE_RUNTIME_WORKER_QUEUE_LIMIT`，默认 100
- `MY_MATE_RUNTIME_WORKER_QUEUE_TIMEOUT_MS`，默认 120000
- `MY_MATE_RUNTIME_WORKER_DEFAULT_CPUS`，默认 1
- `MY_MATE_RUNTIME_WORKER_DEFAULT_MEMORY_MB`，默认 1024
- `MY_MATE_RUNTIME_WORKER_DEFAULT_PIDS`，默认 256

### 12.3 Harness/Provider

- `MY_MATE_CODEX_COMMAND`、`MY_MATE_CODEX_HARNESS`
- `MY_MATE_CLAUDE_SDK_COMMAND`、`MY_MATE_CLAUDE_HARNESS`
- `MY_MATE_KIMI_COMMAND`
- `MY_MATE_GLM_ANTHROPIC_BASE_URL`、Provider credential env
- `MY_MATE_PLANNER_PROVIDER`、`MY_MATE_PLANNER_LLM_*`
- `MY_MATE_EVALUATOR_*`

### 12.4 Retention/Recovery

- `MY_MATE_CONVERSATION_EVENT_HOT_MAX_EVENTS`，默认 2000
- `MY_MATE_CONVERSATION_EVENT_HOT_MAX_AGE_HOURS`
- `MY_MATE_CONVERSATION_EVENT_COLD_RETENTION_HOURS`
- `MY_MATE_CONVERSATION_EVENT_ALLOW_DESTRUCTIVE_PURGE`，默认 false
- `MY_MATE_OBSERVABILITY_RETENTION_HOURS`，默认 90 days；0 表示不自动删
- `MY_MATE_RECOVERY_SCAN_INTERVAL_MS`，默认 1000
- `MY_MATE_AGENT_DAG_SUPERVISOR_INTERVAL_MS`，默认 1000

完整值以 `services/control-plane/src/config.ts`、Gateway `config.ts`、Worker `daemon.ts` 和 Desktop `main.cjs` 为准；不要在文档中固化 credential value。

## 13. 启动和恢复顺序

Control Plane production startup：

1. 校验 Desktop runtime 配置。
2. 获取 data directory lease。
3. 初始化 Plugin Host。
4. 创建 execution adapter、WorkerHub、Provisioner、Dispatcher、Express app。
5. 附加 Worker Manager WS 和 Conversation WS。
6. 初始化 MCP Host。
7. 恢复 pending Evaluation。
8. reconcile Runtime state/containers/leases，并 redispatch。
9. 扫描 timeout compensation。
10. 恢复 requested failure replay。
11. listen HTTP。
12. 恢复 Conversation checkpoints 和 AgentDags。
13. 启动 AgentDag、timeout、memory、schedule watchdog。

Shutdown：停止 watchdog/monitor，关闭 MCP child/transport、WorkerHub、ConversationHub、HTTP server，最后 release data directory lease。

## 14. 健康、诊断和观测

### 14.1 Health/Doctor

- Control Plane `/health`：服务和 runtime 基础状态。
- Runtime Worker `/health`：build provenance、supported harnesses。
- Doctor `quick`：storage/config/basic runtime。
- Doctor `docker`：Docker daemon、image、deterministic worker readiness。
- Doctor `model`：指定 runtime/connection 配置；`--model-probe` 才做 live provider call。

必须区分：Docker deterministic ready、model configured、live model verified。

### 14.2 Dashboard

- run/session/decision backlog；
- worker/queue/cleanup/reconciliation/container；
- success rate、P95、retry、token、effective cost；
- Agent/model/work package cost attribution 和 coverage；
- recent failures/waiting runs/approval/human input hotspots；
- trace/runtime/evaluation/usage correlation。

### 14.3 Evidence 和 Cost

- Evidence V2 source 区分 provider-reported 与 synthetic。
- usage 可 available/partial/unavailable。
- cost 优先 provider-reported；只有 exact catalog match 才估算；未知保持 null。
- secret、private prompt 和完整本机 path 不进入普通 evidence。

## 15. 测试与验证

### 15.1 当前 clean baseline 证据

`output/verification/verification-report.md` 记录：

- 生成时间：2026-08-04T13:20:06Z
- commit：`dd8d1b8`
- dirty worktree：no
- Node：22.12.0
- test files：134
- test cases：867
- `npm run check`：passed
- `npm test`：passed
- 该次报告未运行 Desktop production-incident E2E 和 Conversation recovery E2E。

当前工作树后来又增加了测试和实现，不能用上述 clean report 宣称当前 dirty tree 已完整通过。

### 15.2 当前测试分布观察

按当前文件名和 `test(`/`it(` 语法近似统计：

| 区域 | test files | 约 test declarations |
| --- | ---: | ---: |
| Control Plane | 101 | 707 |
| Studio | 29 | 206 |
| Mobile | 6 | 67 |
| Desktop | 11 | 59 |
| API Gateway | 3 | 44 |
| Runtime Worker | 8 | 25 |
| CLI | 3 | 19 |
| Shared Types | 2 | 5 |

该统计包含聚合文件/fixture 命名误差，只用于覆盖规模判断，不替代 test runner 输出。

### 15.3 验证层次

1. `npm run check`：Node version、release scripts、generated drift、TypeScript、Studio/Desktop static/unit。
2. `npm test`：Shared Types、Runtime Worker、Control Plane、Gateway、CLI、Mobile。
3. `npm run verification`：check + test + report。
4. Runtime smoke：local、Docker、recovery、agent harness。
5. Studio visual matrix：Chrome、Conversation、Workflow、Runtime Graph。
6. Electron E2E：真实窗口、Workspace、Proposal/Gate/Preview/Change Set。
7. Live provider acceptance：显式 credential-aware、可选 judge。
8. Endurance：1m/2m token、Kimi soak、fault matrix、Luna protocol。

测试通过不能替代真实用户链 E2E，尤其是原生 Preview、Workspace Apply、Human Gate 就近操作和刷新恢复。

## 16. CI/CD

### 16.1 CI

`.github/workflows/ci.yml` 在 PR/main：

- 固定 Node 22.12.0；
- 分 package `npm ci`；
- `npm run verification`；
- 上传 verification report。

### 16.2 Runtime Worker Release

- tag/package version 对齐。
- release script checks。
- versioned image build/provenance verify。
- CycloneDX SBOM 和 SHA-256。
- Grype/SARIF，Critical vulnerability gate。
- deterministic Docker smoke + restart recovery smoke。
- 可选 live provider acceptance。
- tag 发布 GHCR digest，provenance/SBOM attestation，GitHub OIDC cosign 签名和验证。

### 16.3 Desktop Release

- Windows runner。
- Desktop check。
- Electron Workflow E2E 和 evidence upload。
- NSIS installer，tag release 要求签名配置。
- SHA-256 manifest。
- GitHub release assets。

### 16.4 Live Provider

独立 workflow 接受 selected providers、judge 和 require-configured 参数；没有 secret 时不得伪造 passed。Docker Agent Harness acceptance 允许报告 unavailable，而不是错误地通过。

## 17. 运维 Runbook

### 17.1 开发环境启动前

```powershell
node --version
npm run workspace:status
npm run build:protocol
```

要求 Node `>=22.12.0 <23`。

### 17.2 本地完整栈

```powershell
npm --prefix services/control-plane run dev
npm --prefix services/api-gateway run dev
npm --prefix apps/studio run dev
```

或使用 Electron：

```powershell
npm run desktop:dev
```

### 17.3 检查 Docker Runtime

```powershell
npm run runtime-worker:image
npm run runtime-worker:verify-image
npm run my-mate -- doctor --mode docker
npm run runtime-worker:smoke
```

### 17.4 检查 Artifact Worker

```powershell
npm run artifact-worker:image
npm run artifact-worker:smoke
```

### 17.5 常见故障定位

| 症状 | 首查 |
| --- | --- |
| Control Plane 启动失败且 data dir in use | `.control-plane.lock/owner.json`、已有进程、`MY_MATE_DATA_DIR`。不要直接删活跃 lock。 |
| Studio 404 某 API | Gateway `PROXY_RULES`、method/path、OpenAPI 是否同步。 |
| Task 一直 preparing | Conversation lease/checkpoint、Provider connection、AgentDag supervisor、latest events。 |
| Worker queue/stale | Doctor、WorkerHub summary、container/lease/reconciliation、image version。 |
| Human Gate 不继续 | Gate status、resolve payload、auto_resume、AgentDag supervisor。 |
| Change Set 不能 Apply | Desktop binding/capability、source hash conflict、sandbox hash、idempotency state。 |
| Preview stale/crashed | browser preview record、Desktop surface lifecycle、owner Session、显式 reopen。 |
| 质量状态不可信 | scorecard/evaluation 是否实际持久化；不要只看 Run completed。 |
| Memory recall 异常 | snapshot/turn context、retrieval status、embedding fallback、Workspace scope。 |

## 18. 当前生产化风险

| 风险 | 当前状态 | 建议门禁 |
| --- | --- | --- |
| Dirty candidate | 大量源码/文档未提交 | clean candidate + full verification + new HEAD verification。 |
| Studio 巨型 composition | 功能集中，局部 render 容易漂移 | P0 先统一 Task projection/action，再模块化。 |
| Control Plane 巨型 route root | 299 route、22k 行 app | 按 domain registrar 拆分，保持一份 auth/audit middleware。 |
| Tool side-effect fence | 评审指出 lease fence 仍需强化 | 工具执行前和提交副作用前显式 fence/abort。 |
| Desktop Apply retry | 稳定 idempotency intent 未完全串联 | IPC timeout/reconnect/retry 复用同一 key。 |
| Default file-json 容量 | materializer/event 已达数百 MiB | 生产默认 SQLite、retention/compaction、容量告警。 |
| Mobile auth | env token 为主 | IdP、secure storage、refresh/expiry/recovery。 |
| OpenAPI/allowlist drift | 三份接口面需同步 | CI 增加 route/allowlist/OpenAPI consistency check。 |
| Live Provider variability | opt-in，endpoint/usage 可能不完整 | 按 provider lane 报告 configured/verified/blocked，不汇总伪成功。 |

## 19. 变更发布检查表

跨模块功能至少确认：

- [ ] 领域 record/schema 是否新增或迁移。
- [ ] Store 是否 Workspace-scoped。
- [ ] Control Plane route、permission、audit 是否齐全。
- [ ] Gateway method/path allowlist 是否开放。
- [ ] OpenAPI 和 generated shared types 是否同步。
- [ ] Studio/Mobile/CLI 是否只消费公开 projection。
- [ ] Desktop-only 操作是否留在 internal bridge。
- [ ] risk/approval/idempotency/recovery 是否定义。
- [ ] secret、path、prompt/evidence redaction 是否验证。
- [ ] unit/integration/visual/Electron/live 中哪些层必须通过。
- [ ] 状态文档和 evidence index 是否更新。
