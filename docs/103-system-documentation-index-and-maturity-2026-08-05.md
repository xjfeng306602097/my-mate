# My Mate 文档总索引与能力成熟度

日期：2026-08-05  
用途：作为当前系统文档入口，说明阅读顺序、事实优先级、能力成熟度和历史文档定位。

## 1. 本轮产出物

| 文档 | 解决的问题 |
| --- | --- |
| `docs/97-studio-current-feature-inventory-2026-08-05.md` | Studio 当前有哪些功能。 |
| `docs/98-studio-product-review-and-next-priorities-2026-08-05.md` | Studio 当前体验问题、P0/P1/P2 优先级。 |
| `docs/99-system-architecture-overview-2026-08-05.md` | 整个系统是什么、边界在哪里、对象如何关联。 |
| `docs/100-system-module-core-implementation-2026-08-05.md` | 每个 app/service/domain 的核心实现和代码入口。 |
| `docs/101-system-business-flow-architecture-2026-08-05.md` | Task、DAG、Worker、Workspace、Memory 等端到端业务流程。 |
| `docs/102-system-data-api-security-operations-2026-08-05.md` | 数据、API、身份、安全、配置、运维、测试和发布。 |
| 本文 | 总索引、成熟度、术语和文档维护规则。 |

## 2. 建议阅读顺序

### 2.1 新成员快速理解

1. `README.md`
2. `docs/99-system-architecture-overview-2026-08-05.md`
3. `docs/101-system-business-flow-architecture-2026-08-05.md`
4. 按负责模块读 `docs/100-system-module-core-implementation-2026-08-05.md`
5. 开发或部署前读 `docs/102-system-data-api-security-operations-2026-08-05.md`

### 2.2 Studio 产品与前端

1. `docs/97-studio-current-feature-inventory-2026-08-05.md`
2. `docs/98-studio-product-review-and-next-priorities-2026-08-05.md`
3. `docs/36-product-intelligence-human-surface-contract.md`
4. `docs/86-conversation-first-task-workspace-browser-preview.md`
5. `docs/87-conversation-first-task-workspace-delivery-handoff.md`

### 2.3 Agent/DAG/Runtime

1. `docs/69-unified-orchestration-protocol.md`
2. `docs/72-native-agent-runtime.md`
3. `docs/70-long-task-runtime-and-business-flow.md`
4. `docs/89-agent-dag-control-flow-closure.md`
5. `docs/94-agent-dag-final-account-handoff-2026-08-04.md`

### 2.4 安全、Workspace 和交付

1. `docs/40-desktop-host-and-workspace-capability-architecture.md`
2. `docs/41-desktop-runtime-workspace-context-handoff.md`
3. `docs/42-risk-routed-runtime-and-sandbox-change-sets.md`
4. `docs/44-desktop-workspace-binding-and-autonomy-runtime.md`
5. `docs/46-general-artifact-worker-delivery.md`
6. `docs/47-project-task-workspace-and-durable-artifacts.md`

## 3. 事实优先级

文档发生冲突时按以下顺序判断：

1. 当前可执行源码和 JSON Schema。
2. 当前测试对行为的断言。
3. OpenAPI + generated shared types 对公开 API 的约束。
4. 最新 clean verification/evidence 对已验收行为的证明。
5. `docs/08`、`docs/19` 和本轮 `97-103` 当前状态文档。
6. 专题交付/closure 文档。
7. architecture/blueprint/roadmap 文档。
8. 早期参考、竞品分析和已退役 OpenClaw 设计。

任何“Done”都应回答三个问题：

- 代码是否存在？
- 当前 candidate 是否通过相应验证？
- 真实 Desktop/live Provider 边界是否实际跑过？

## 4. 成熟度标签

| 标签 | 定义 |
| --- | --- |
| `Implemented` | 当前源码有完整 handler/store/UI 或 CLI，至少有自动化覆盖。 |
| `Accepted` | 在 Implemented 基础上，有对应 clean/真实 E2E 或明确 closure evidence。 |
| `Configured` | 实现存在，但依赖 Docker、Provider secret、Desktop capability 或外部服务。 |
| `Candidate` | 当前 dirty 工作树有实现和 focused test，但尚未形成 clean release baseline。 |
| `Compatibility` | 为历史记录/旧调用保留，不应成为新功能入口。 |
| `Deferred` | 明确未完成或下一阶段。 |

一个能力可以同时是 `Implemented + Configured`，表示代码完整但运行依赖外部配置。

## 5. 能力成熟度矩阵

| 能力 | 代码/API | 用户面 | 验证状态 | 当前标签 | 主要边界 |
| --- | --- | --- | --- | --- | --- |
| Conversation-first Task | 完整 | Studio/Mobile | clean tests + 历史 E2E | Implemented/Accepted | 当前长任务状态与下一动作仍需 P0 收口。 |
| MissionSpec/Interview/Decision | 完整 | Task/Mission workspace | integration tests | Implemented | 普通用户不应看到协议字段。 |
| Unified DagProposal | 完整 | Studio review | R5/R6 AgentDag E2E | Accepted | 当前 candidate 仍 dirty。 |
| AgentDag generic routing | 完整 | Agent Activity/Task | R5/R6 clean closure | Accepted | 不重写；继续补产品投影。 |
| Agent/Reviewer/Human Gate | 完整 | Studio/Inbox | focused + Desktop evidence | Accepted | Gate 就近 CTA 是体验 P0。 |
| Agent real activity timeline | 后端 events/result 已有 | 展示不完整 | candidate tests | Candidate | tool/command/intermediate output 尚未完整呈现。 |
| Workflow Template authoring | 完整 | Studio Builder | unit/visual/历史 Desktop E2E | Implemented | 当前 candidate E2E、Loop 语义待补。 |
| Legacy Template RunPlan Runtime | 完整 | CLI/Mobile/Studio Advanced | Docker smoke/scorecard/replay | Accepted | 新 Proposal 不应回落二次编译。 |
| Runtime Worker Manager | 完整 | Runtime Dashboard | local/docker/recovery smoke | Accepted/Configured | Docker 和 image 必须准备。 |
| Codex Harness | 完整 | Provider/Agent binding | live acceptance 记录 | Implemented/Configured | 依赖 app-server credential/image。 |
| Claude SDK/GLM Harness | 完整 | Provider/Agent binding | live acceptance 记录 | Implemented/Configured | endpoint/credential/TLS。 |
| Kimi Harness/resilience | 完整 | Provider/Agent binding | fault matrix + 2h soak | Accepted/Configured | Provider 未报告 usage 时保持 blocked。 |
| Evidence V2 | 完整 | Graph/Trace/Agent detail | fixture/live tests | Accepted | synthetic 和 reported 必须区分。 |
| Scorecard/Evaluation | 完整 | Studio/Mobile/CLI | deterministic/live opt-in | Accepted/Configured | quality judge 不是默认必跑。 |
| Trace/Audit Replay | 完整 | Studio/Mobile/CLI | operator Docker smoke | Accepted | legacy Run 可 partial。 |
| Rerun/Failure Replay | 完整 | CLI/Runtime Graph | recovery tests/smoke | Accepted | 两者语义不同。 |
| Timeout compensation/recovery | 完整 | Runtime Recovery | restart recovery smoke | Accepted | 依赖 cleanup/lease 正确结算。 |
| Desktop service supervision | 完整 | System Details | Desktop unit/build E2E | Implemented | package runtime 和端口占用。 |
| Workspace capability/binding | 完整 | Task/Settings | Desktop + Control Plane tests | Accepted | revoke/expiry 专门 UI 待补。 |
| Sandbox Change Set | 完整 | Task/Inbox | 历史 visual/E2E | Implemented/Candidate | stable apply idempotency 是 P0。 |
| Static Task Preview | 完整 | Task Preview | TW-01..04 evidence | Accepted | dev-server supervision TW-05 未做。 |
| Browser Capability | 完整 | Conversation/Preview | smoke + tests | Implemented/Configured | 依赖 Desktop browser host。 |
| Web search/fetch | 完整 | Conversation tools | security tests | Implemented/Configured | search provider key 可选。 |
| MCP Host | 完整 | Registry | real SDK test | Implemented/Configured | OAuth、legacy SSE、sampling 未做。 |
| Capability/Plugin Host | 完整 | Registry | plugin tests | Implemented | in-process third-party plugin 仍是 trusted code。 |
| 15 Core Skills | 完整 | Skills/Agent | activation/lockfile tests | Implemented | Skill 不自动授予 capability。 |
| Executable Skill script | 完整 | Skills | Docker/approval tests | Implemented/Configured | 仅声明 script，必须 Docker。 |
| Artifact Worker | 完整 | Conversation/Outputs | image smoke | Implemented/Configured | 当前仅 PDF/DOCX/PPTX/XLSX。 |
| Durable Task artifacts | 完整 | Outputs/download/preview | integration tests | Implemented | media/archive adapter 不包含在内。 |
| Long-term Memory M1-M11 | 完整 | Memory Center/Task | focused suites | Implemented/Configured | embeddings/KG/external sync 可选。 |
| Memory encryption/backup | 完整 | Memory Operations | security/recovery tests | Implemented | key/backup 运维策略需部署定义。 |
| Scheduled Tasks | 完整 | Studio Scheduled | store/runner/live smoke | Implemented | push notification 尚未完成。 |
| Proactive Supervisor | 完整 | Tasks/Inbox | focused integration | Implemented | candidate clean baseline 待统一。 |
| Autopilot | 完整 | Task/Settings | focused integration | Implemented | 不绕过 approval/Workspace gate。 |
| Generated Mission UI Plan | 完整 | Studio Task | whitelist/fallback tests | Implemented | 仅注册 component，禁止 arbitrary HTML/code。 |
| Multi-workspace/RBAC | 完整 | Account/Settings/CLI | tenancy tests | Accepted | production IdP 未接。 |
| Hash-chain audit | 完整 | Account/System/CLI | governance/tenancy tests | Accepted | 不是外部 SIEM。 |
| Registry Governance | 完整 | Studio/CLI | conflict/self-review tests | Accepted | protected resource 范围以 policy 为准。 |
| File JSON storage | 完整，默认 | 无直接 UI | storage tests | Implemented | 大数据目录性能/容量风险。 |
| SQLite storage | 完整，可迁移 | 运维 | migration tests | Implemented/Configured | 非默认，需要部署选择。 |
| Mobile control shell | 完整 | Expo app | type/unit tests | Implemented | 登录、push、offline deferred。 |
| Windows Desktop release | 完整 pipeline | NSIS/updater | workflow gate | Implemented/Configured | tag 签名 secret。 |
| Runtime signed release | 完整 pipeline | GHCR image | SBOM/scan/smoke/cosign | Implemented/Configured | tag/OIDC/registry。 |
| OpenClaw runtime/provider | 新入口已退役 | 无产品入口 | compatibility tests | Compatibility | 只保留历史字段读取。 |

## 6. 当前主要未完成项

### 6.1 P0 发布门禁

- 统一用户态 Task 状态和唯一 Next Action。
- Activity 在完整/局部刷新、SSE 重连后稳定。
- Human Gate 在当前上下文就近操作。
- Agent Conversation 显示真实 turn/tool/command/output。
- Conversation turn fence 覆盖副作用执行前和提交前。
- Desktop Change Set Apply 贯通稳定 Idempotency-Key。
- 当前 AgentDag/Supervisor/Provider/runtime facts/Workspace candidate 形成 clean baseline。

### 6.2 P1 产品理解成本

- Proposal 阶段、关键路径、并行、Agent 分工概览。
- 隐藏 raw ID/JSON/legacy reply，统一人类语言。
- Conversation/Runbook/Activity/Summary 结果去重。
- Task tree Active/Needs me/Completed/Archived。
- 基于真实指标拆分 render performance。

### 6.3 P2 与长期产品化

- Workflow Builder 当前 candidate Desktop E2E。
- 区分 For each/parallel 和真正 bounded feedback loop。
- Inputs/Outputs contract 一等 UI。
- 可访问性、窄屏、滚动和字号收敛。
- Mobile IdP、secure credential lifecycle、push、offline/degraded network。
- Supervised development-server Preview (`TW-05`)。

## 7. 现有文档分类索引

### 7.1 当前状态与追踪

- `docs/08-current-status-and-next-steps.md`：仓库当前状态入口。
- `docs/19-progress-tracking-checklist.md`：权威任务/验收 tracking board。
- `docs/74-review-findings-2026-07-27.md`：代码评审 backlog。
- `docs/77-p0-p5-p6-baseline.md`：P0-P5 baseline 和 P6 gate。
- `docs/95-post-agentdag-workstream-priority-2026-08-04.md`：AgentDag 后优先级。
- `docs/96-chatgpt-backend-p0-closure-2026-08-04.md`：Backend P0 closure。
- `docs/97-103`：本轮当前系统/Studio 文档套件。

### 7.2 总体产品与早期架构

- `docs/01-my-mate-overall-architecture.md`
- `docs/02-my-mate-implementation-roadmap.md`
- `docs/03-my-mate-schema-and-api-draft.md`
- `docs/04-my-mate-repository-structure.md`
- `docs/05-my-mate-interaction-architecture.md`
- `docs/07-visual-acceptance-guide.md`
- `docs/09-conversation-first-orchestrator-redesign.md`
- `docs/12-phased-implementation-plan.md`

这些文件对设计动机有价值，但 Schema、API 和目录描述可能早于当前实现。

### 7.3 参考系统与历史 OpenClaw

- `docs/06-my-mate-openclaw-integration-plan.md`
- `docs/10-bilibili-reference-video-review.md`
- `docs/11-openclaw-conversation-product-implementation.md`
- `docs/13-dual-video-product-alignment.md`
- `docs/14-hermes-desktop-gap-analysis-and-next-iteration-plan.md`
- `docs/18-openclaw-end-to-end-flow.md`
- `docs/22-27` HomeRail architecture/comparison/closure/blueprint。

用途是保留决策来源；OpenClaw 不再是当前 Runtime 或 Provider 新入口。

### 7.4 Mission、Planner、DAG 和 Agent Runtime

- `docs/15-studio-v2-orchestrator-workbench.md`
- `docs/16-dag-proposal-domain-and-api-draft.md`
- `docs/17-dag-proposal-code-change-plan.md`
- `docs/20-mission-workspace-contract.md`
- `docs/33-35` runtime edge/materializer/authoring closure。
- `docs/68-agent-and-cron-v2.md`
- `docs/69-unified-orchestration-protocol.md`
- `docs/70-long-task-runtime-and-business-flow.md`
- `docs/71-dag-long-task-closeout.md`
- `docs/72-native-agent-runtime.md`
- `docs/73-context-engine-and-tiered-memory.md`
- `docs/75-76` graph engineering design。
- `docs/89-94` AgentDag control-flow closure 和 handoff。

### 7.5 Identity、治理、观测、恢复和发布

- `docs/28-data-02-tenancy-governance.md`
- `docs/29-data-03-registry-governance.md`
- `docs/30-obs-02-cost-attribution.md`
- `docs/31-oc-02-timeout-compensation-failure-replay.md`
- `docs/32-runtime-worker-release-engineering.md`
- `docs/83-conversation-event-retention.md`
- `docs/84-real-provider-luna-endurance.md`
- `docs/85-kimi-provider-resilience-and-soak.md`

### 7.6 Product Intelligence

- `docs/36-product-intelligence-human-surface-contract.md`
- `docs/37-product-intelligence-adaptive-task-closure.md`
- `docs/38-product-intelligence-autonomy-repair-quality-closure.md`
- `docs/39-ai-01-genui-01-sup-01-product-intelligence-closure.md`

### 7.7 Desktop、Workspace、Preview 和 Artifact

- `docs/40-desktop-host-and-workspace-capability-architecture.md`
- `docs/41-desktop-runtime-workspace-context-handoff.md`
- `docs/42-risk-routed-runtime-and-sandbox-change-sets.md`
- `docs/43-studio-rendering-and-session-performance.md`
- `docs/44-desktop-workspace-binding-and-autonomy-runtime.md`
- `docs/45-conversation-file-target-resolution.md`
- `docs/46-general-artifact-worker-delivery.md`
- `docs/47-project-task-workspace-and-durable-artifacts.md`
- `docs/65-artifact-worker.md`
- `docs/66-conversation-coding-transaction.md`
- `docs/75-product-engineering-closure.md`
- `docs/86-88` Conversation-first Task Workspace/Preview 设计、交付和 handoff。

### 7.8 Capability、Web、Browser、MCP 和 Skills

- `docs/48-capability-registry-and-plugin-host.md`
- `docs/49-web-search-and-fetch-capability.md`
- `docs/50-browser-capability-host.md`
- `docs/51-mcp-host-and-connector-registry.md`
- `docs/63-m12-executable-skill-host.md`
- `docs/64-m13-m17-skill-platform.md`

### 7.9 Memory

- `docs/52-long-term-memory-core.md`
- `docs/53-long-term-memory-policy-and-tools.md`
- `docs/54-long-term-memory-snapshot-and-session-recall.md`
- `docs/55-task-checkpoints-and-automatic-continuation.md`
- `docs/56-hybrid-memory-retrieval-and-mempalace-provider.md`
- `docs/57-memory-center-lifecycle-and-background-review.md`
- `docs/58-memory-intelligence-and-intent-routing.md`
- `docs/59-memory-production-hardening-and-proactive-reuse.md`
- `docs/60-m9-memory-activation-feedback-and-guided-onboarding.md`
- `docs/61-m10-memory-operational-security-and-recovery.md`
- `docs/62-m11-collaborative-memory-and-external-sync.md`
- `docs/67-m18-m21-productization-roadmap.md`

## 8. 验证证据索引

### 8.1 机器可读总索引

- `docs/verification-evidence-index.json`
- `output/verification/verification-report.md`

### 8.2 AgentDag

- `docs/evidence/agent-dag-control-flow-e2e-20260804/`
- `docs/evidence/2026-08-03-auto-dag-r14-terra/`
- `docs/evidence/2026-08-03-auto-dag-r15-terra/`
- `docs/evidence/desktop-auto-dag-long-task-e2e-20260802/`

### 8.3 Preview/Conversation

- `output/tw01-tw04-electron-e2e-2026-08-01/`
- `output/desktop-conversation-resilience-e2e/`（存在报告入口不等于最新 clean run 已执行）

### 8.4 运行与发布

- `tmp/live-acceptance/`：本地 live acceptance 输出，存在时使用。
- GitHub Actions artifact：verification、runtime-worker release evidence、Desktop E2E、live provider acceptance。

证据目录可能包含历史失败、blocked 和 skipped。阅读时必须看 manifest/result status，不能只因截图或 JSON 存在就判定 passed。

## 9. 代码入口速查

| 要找什么 | 从哪里开始 |
| --- | --- |
| Studio 某按钮/页面 | `apps/studio/src/app.js`，再查对应 `*-model.js`。 |
| Desktop IPC/能力 | `apps/desktop/electron/preload.cjs` -> `main.cjs` -> `src/*host*.cjs`。 |
| Mobile Task 行为 | `apps/mobile/app/tasks/[sessionId].tsx` -> `lib/api.ts` / `lib/task-thread.ts`。 |
| 公开 API 为什么到不了 | Gateway `PROXY_RULES` -> OpenAPI -> Control Plane `app.ts`。 |
| Task detail 字段来源 | `task-workspace-projection.ts`、`mission-workspace.ts`、`mission-materializer.ts`。 |
| Conversation/工具 | `conversation-provider.ts`、`conversation-tools.ts`、`conversation-action-store.ts`。 |
| Proposal/AgentDag | `dag-proposal-store.ts`、`orchestration-protocol.ts`、`agent-dag-runner.ts`。 |
| Template Run | `run-plan-compiler.ts`、`runtime/runtime-engine.ts`。 |
| Docker Worker | `worker-runtime-dispatcher.ts`、`node-provisioner.ts`、Runtime Worker `manager-client.ts`。 |
| Workspace Apply | Desktop `main.cjs`、`workspace-binding-store.ts`、`runtime/workspace-change-set.ts`。 |
| Provider | `provider-connection-store.ts`、`provider-fetch.ts`、Runtime Worker harness/adapter。 |
| Memory | `memory-*.ts`，按 `docs/100` 子域表定位。 |
| 质量/Replay | `evaluation/*`、`runtime/runtime-recovery-service.ts`。 |
| 存储 | `storage-backend.ts`、各 `*-store.ts`、`config.ts` data dirs。 |

## 10. 术语表

| 术语 | 当前含义 |
| --- | --- |
| Task | 用户语言；由 Session/Mission workspace projection 承载。 |
| Session | Task 的对话、上下文、附件和审计容器。 |
| Mission | Session 的业务 read model；强调目标、route、work、checkpoint、output。 |
| MissionSpec | 任务目标、约束、deliverables、acceptance 的版本化事实。 |
| OrchestrationDecision | direct/template/dynamic/manual 的选择和证据。 |
| DagProposal | 可审核、可修订、不可直接执行的 DAG 提案。 |
| DagDefinition | Proposal 内的版本化图和 state contract。 |
| AgentDag | Proposal confirm 后生成的 pinned native execution aggregate。 |
| AgentTask | AgentDag 中一个节点的 durable work item。 |
| AgentRun | 一次 AgentTask 执行尝试。 |
| Workflow Template | 可复用 authoring 模板。 |
| Run | 模板/legacy runtime 的一次执行聚合。 |
| RunPlan | Run 的 frozen compiled graph。 |
| NodeRun | RunPlan 节点的一次 runtime state。 |
| RuntimeJob | Dispatcher 交给 Worker 的执行单元。 |
| Handoff | 节点通过 output port 交给后继的结构化结果。 |
| Artifact | 持久化输出/文件引用。 |
| Evidence | Provider/model/tool/job 层可审计证据。 |
| Workspace | tenant；不要与本机文件夹混淆。 |
| Local Project | Desktop 注册的本机目录。 |
| Workspace Binding | Session 获得的本机目录 capability。 |
| Task Workspace | Task 与 Project/Binding/output 的关系。 |
| Run Workspace | Worker 使用的隔离项目副本。 |
| Change Set | Run Workspace 相对源 Project 的待审差异。 |
| Capability | 工具/Provider/hook/skill/exporter/platform 的可执行声明。 |
| Skill | 指令、activation、allowed tools 和 output contract；本身不授予权限。 |
| Conversation Action | 一次工具调用的 durable lifecycle。 |
| Scorecard | 确定性 pipeline 检查。 |
| Evaluation | 多维 verdict，可包含独立 model judge。 |
| Replay | 不执行副作用的状态重建验证。 |
| Rerun | 从 frozen plan 创建新 Run。 |
| Failure Replay | 重执行一个失败 Job/Node。 |

## 11. 文档维护规则

### 11.1 功能变更

修改一个跨模块能力时，至少更新：

1. 对应代码和测试。
2. JSON Schema/OpenAPI/generated types（适用时）。
3. `docs/08` 当前状态和 `docs/19` tracking（状态变化时）。
4. 本套 `99-103` 中受影响的架构、模块、流程或成熟度。
5. 专题 closure/handoff 和 evidence index（完成验收时）。

### 11.2 状态措辞

- “实现”只说明代码存在。
- “通过”必须附命令、时间、commit/candidate 和结果。
- “真实 Provider 通过”必须附 provider/model/credential lane 和 evidence，不能由 fixture 推断。
- “Desktop 通过”必须说明 browser-only、Electron renderer、native surface 还是完整 E2E。
- “完成”必须列出明确 non-goals 和 remaining hardening。

### 11.3 防止文档漂移

- 文件头写日期和代码基线。
- 历史设计不原地改写成当前事实；新增 closure/status 文档并链接。
- 已退役名词标记 Compatibility，不删除历史记录。
- API 数量和代码规模是时间点观察，后续变化时更新日期，不作为永久常量。
- 不把 `services/control-plane/data` 中的真实运行记录、路径、connection 名称或 secret 复制进公开文档。

## 12. 本轮核查结论

- 系统范围已覆盖 apps、services、shared contracts、schemas、plugins、skills、scripts、CI 和 evidence。
- 现有 90 多份专题文档已按领域重新编目。
- 当前核心架构是 Conversation-first + reviewed AgentDag + Native Agent Runtime；legacy Workflow Run 仍是有效兼容执行路径。
- Control Plane、Studio 的大文件是维护风险，但不是另起一套状态/后端的理由。
- 下一步应先完成 `docs/98` 的 P0 发布门禁，再做大规模模块拆分或新增产品面。
