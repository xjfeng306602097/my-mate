# Agent Runtime 减法与优化跟踪计划

创建日期：2026-08-16\
最后更新：2026-08-31\
状态：Phase A / Phase B complete，Phase C follow-up in progress，Phase D follow-up slice complete（RS-P1-04 仍在 In progress；RS-P1-05、RS-P1-06 已完成；RS-P0-07 调度 authority claim/fencing 已完成；兼容性删除仍处于观察期；Provider/evaluator 仍需授权）\
架构依据：[121 Agent Harness Comparison and Runtime Simplification](./121-agent-harness-comparison-and-runtime-simplification-2026-08-16.md)

## 1. 计划目的

本文件是下一轮 Agent Runtime、DAG Workflow、Task Activity、存储和 Studio 模块化工作的唯一跟踪入口。

它回答四个问题：

1. 下一步具体做什么。
2. 为什么现在做。
3. 什么证据才算完成。
4. 哪些工作明确暂缓或禁止进入本轮。

本计划不是能力愿望清单。任何新需求只有同时满足用户价值、运行时边界、测试方案和退出条件，才允许进入 Tracking Board。

## 2. 目标状态

完成本计划后，用户和系统应分别看到以下结构。

### 2.1 用户看到的结构

- Task 是唯一工作入口。
- 每个新 Turn 的执行结果只有 Direct 或 Workflow。
- 每次触发持久 DAG，在 Task Activity 中形成一个独立 Workflow Run。
- 正在执行的 Workflow Run 优先展示。
- 历史 Workflow Run 保留最终结果，点击后才加载节点、Agent、工具、重试和 Outputs。
- 每个阻塞状态只给一个明确 Next Action。

### 2.2 系统内部结构

- AgentDag 和 Native Agent Runtime 保持唯一执行权威。
- WorkflowRunSummary 是现有持久事实的只读投影，不增加第二套 Run 状态机。
- TaskActivityEvent 是后端统一投影协议，不替代底层 Session、DAG、AgentRun、Gate、Checkpoint 或 Change Set 记录。
- Retry、Reviewer rework 和 resume 通过 Attempt 表达，不能生成新的逻辑节点。
- 所有副作用操作都具备幂等、超时、终态、启动恢复和重放语义。
- 事件热路径使用索引和 cursor，不随 Session 历史总量线性扫描。

## 3. 使用和更新规则

### 3.1 状态枚举

| 状态 | 含义 |
| --- | --- |
| Not started | 尚未进入实现 |
| Ready | 依赖已满足，可以开始 |
| In progress | 已有明确 Owner 和工作分支或本地改动 |
| Blocked | 存在已记录且当前无法自行消除的外部依赖 |
| Verification | 实现完成，正在跑回归或收集证据 |
| Done | 代码、测试、用户结果和文档证据全部完成 |
| Deferred | 明确不在当前计划周期内 |

### 3.2 更新要求

每次更新任务必须记录：

- Status
- Owner
- 修改范围
- 验证命令
- 证据路径
- 未解决风险

只有单元测试通过不能标记 Done。影响 Studio 或 Desktop 的任务必须包含真实浏览器或 Desktop E2E；影响恢复、幂等或超时的任务必须包含进程中断或重复请求验证。

### 3.3 工作区约束

当前 worktree 包含大量未提交改动：

- 禁止 git add -A。
- 禁止 git reset --hard、git checkout -- 和 git clean。
- 大文件使用 git add -p 选择本轮 hunk。
- 新模块优先写入独立文件，减少对 app.ts、app.js 和 styles.css 的冲突。
- 每个 Batch 必须列出允许提交文件和明确排除文件。

## 4. 已完成基线

这些能力是后续工作的前置事实，不在新计划中重复实现。

| ID | 状态 | 基线 | 证据 |
| --- | --- | --- | --- |
| BASE-01 | Done | execution preference 与 turn execution shape 分离 | [119 Execution Strategy Closure](./119-execution-strategy-closure-2026-08-13.md) |
| BASE-02 | Done | 大型 Session 首屏、消息、Timeline 和 Agent inspection 渐进加载 | [Large Session Evidence](./evidence/large-session-progressive-loading-20260815/README.md) |
| BASE-03 | Done | retry 按 dag_id + node_id 归并，不增加逻辑节点卡片 | [Large Session Evidence](./evidence/large-session-progressive-loading-20260815/README.md) |
| BASE-04 | Done | 不合作子 Agent 超时退出并持久化 agent_task_timeout | [Large Session Evidence](./evidence/large-session-progressive-loading-20260815/README.md) |
| BASE-05 | Done | Workspace Change Set Apply 预检失败收口，启动恢复遗留 in_progress | 2026-08-16 workspace-change-set regression；13/13 |

## 5. 阶段和依赖

执行顺序固定为：

1. Phase A：Workflow Run 投影和生命周期闭环。
2. Phase B：事件热路径和 SQLite 默认化。
3. Phase C：Control Plane 与 Studio 模块边界。
4. Phase D：Compatibility 删除、Capability Provider 和效果评估。

主要依赖链：

**RS-P0-01 → RS-P0-02 → RS-P0-03 → RS-P0-04 → RS-P0-06**

**RS-P0-01 → RS-P0-05 → RS-P0-06**

**RS-P0-03 → RS-P1-01 → RS-P1-02 → RS-P1-03**

**RS-P0-02 → RS-P1-04 → RS-P1-05**

**RS-P1-04 / RS-P1-05 → RS-P2-03**

## 6. Phase A：Workflow Run 与生命周期闭环

### 6.1 Tracking Board

| ID | Priority | Status | Owner | 交付物 | 完成标准 | 依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| RS-P0-01 | P0 | Done | Codex main | WorkflowRunSummary 和 WorkflowNodeSummary 只读契约 | 能从现有 AgentDag、Proposal、Result、Gate、Change Set 重建；不新增第二状态机 | BASE-01..05 |
| RS-P0-02 | P0 | Done | Codex main | TaskActivityEvent 统一投影和稳定 lifecycle key | Session、DAG、AgentRun、Gate、Reviewer、Checkpoint、Workspace 事实有单调 sequence 和明确来源 | RS-P0-01 |
| RS-P0-03 | P0 | Done | Codex main | Session Workflow Run 列表、摘要、详情和 cursor API | 首屏只取摘要；详情、Attempt、工具、Outputs 分页；无全历史扫描 | RS-P0-02 |
| RS-P0-04 | P0 | Done | Codex main | Studio Task Activity 按 Workflow Run 展示 | active first；一轮 DAG 一项；点击再加载；retry 不新增节点；结果和 Next Action 唯一 | RS-P0-03 |
| RS-P0-05 | P0 | Done | Codex main | 生命周期终态收敛器和 invariant audit | terminal Run 不残留 active lease、pending retry、in_progress apply 或可自动恢复 checkpoint | RS-P0-01 |
| RS-P0-06 | P0 | Done | Codex main | Workflow lifecycle release gate | 全部 E2E 场景与 invariant 通过，生成机器可读 evidence 和截图 | RS-P0-04, RS-P0-05 |
| RS-P0-07 | P0 | Done (local) | Codex main | Per-workflow authority claim/fencing | AgentDagRunner 与 RuntimeEngine 共享持久 workflow claim；同一 workflow 只能有一个 authority；过期可接管；旧 owner 的 heartbeat/release/write 被 fencing；file-json 与 relational primary 语义一致 | RS-P0-05 |

### 6.2 RS-P0-01 契约边界

WorkflowRunSummary 至少包含：

| 字段 | 说明 |
| --- | --- |
| workflow_run_id | 优先复用 dag_id，不制造平行身份 |
| session_id | 所属 Task |
| proposal_id | 可选的计划来源 |
| status | queued、running、waiting_human、succeeded、failed、cancelled |
| started_at / finished_at | 生命周期边界 |
| progress | completed、failed、skipped、total |
| result_summary | 最终业务结果，不含大段 Agent output |
| next_action | 最多一个用户动作 |
| current_blocker | Gate、review、workspace conflict 或 provider failure |
| output_summary | 最终产物计数和可用状态 |
| node_summaries | 有界逻辑节点摘要 |

禁止：

- 将 WorkflowRunSummary 再持久化成新的权威 Run。
- 在摘要中返回完整消息、reasoning、tool output 或 Artifact 内容。
- 根据 Studio 当前选中状态改变后端事实。

### 6.3 RS-P0-02 Event Envelope

TaskActivityEvent 至少包含：

- session_id
- workflow_run_id
- logical_node_id
- attempt_id
- sequence
- event_type
- lifecycle_phase
- terminal
- occurred_at
- source_kind
- source_id
- summary
- detail_available

Sequence 必须单调；重复事件通过稳定幂等身份折叠。前端不能通过 event_id 推断逻辑节点身份。

### 6.4 RS-P0-05 终态 Invariant

每次 Run 终态和 Control Plane 启动时检查：

1. Workflow Run 只有一个终态。
2. 每个 Attempt 只有一个终态。
3. completed、failed、cancelled DAG 没有有效执行 lease。
4. terminal DAG 没有可自动执行的 retry timer。
5. waiting_human 必须关联真实 Gate、Change Set 或可解释 blocker。
6. terminal Task 没有 in_progress Workspace Apply。
7. terminal Task 没有仍标记 in_progress 的 checkpoint。
8. Agent timeout 后迟到 Promise 不能覆盖已持久化终态。
9. 重放相同幂等请求返回第一次终态结果。
10. 启动恢复不得自动重做可能已经部分执行的 Workspace 副作用。

## 7. Phase B：存储与查询热路径

| ID | Priority | Status | Owner | 交付物 | 完成标准 | 依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| RS-P1-01 | P1 | Done | Codex main | Event hot-path query baseline | file-json 与 SQLite 的消息、DAG、AgentRun、Activity 查询 p50/p95 和扫描量 | RS-P0-03 |
| RS-P1-02 | P1 | Done | Codex main | 新安装默认 SQLite 和受控迁移 | fresh install health 显示 sqlite；旧数据可备份、迁移、校验和回滚 | RS-P1-01 |
| RS-P1-03 | P1 | Done | Codex main | 索引、retention、compaction 和容量告警 | 所有列表 cursor 化；索引有 rebuild/consistency check；容量达到阈值有告警 | RS-P1-02 |

### 7.1 优先迁移的数据

1. Session messages
2. TaskActivityEvent projection
3. AgentRun events
4. AgentDag events
5. Conversation actions
6. Checkpoints 和 Workspace Change Set lookup indexes

### 7.2 存储验收边界

- migration 不改变业务 ID、sequence、时间戳或状态。
- migration 生成 manifest、record count、digest 和备份位置。
- 中断迁移可以重试，不产生重复记录。
- SQLite 不可用时不允许静默回退到一个空 file-json 数据目录。
- file-json 继续支持显式开发模式和离线恢复。

## 8. Phase C：模块边界治理

| ID | Priority | Status | Owner | 交付物 | 完成标准 | 依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| RS-P1-04 | P1 | In progress | Codex main | Control Plane route/domain 模块拆分 | 新 route module 独立测试；app.ts 只组装依赖；迁移模块不直接依赖 Express 全局状态 | RS-P0-02 |
| RS-P1-05 | P1 | Done | Codex main | Studio feature controller/store/view 拆分 | Task Activity、Workflow Detail、Agent inspection、Workspace review 和 Task Composer 不再向 app.js 新增顶层函数；独立 model/render tests；浏览器回归 | RS-P0-04 |
| RS-P1-06 | P1 | Done | Codex main | Studio 样式按 feature 分层 | Task Activity、Task Composer、Workspace Review 使用独立样式层；桌面 drawer/header 视觉回归通过，无 specificity 覆盖回归 | RS-P1-05 |

### 8.1 Control Plane 拆分顺序

1. Session summary、messages 和 Activity query routes（已完成）
2. Workflow Run 和 AgentDag lifecycle routes（已完成）
3. Workspace Binding、Change Set 和 Preview routes
4. Registry、Governance 和 Settings routes
5. Memory、Schedule 和 Supervisor routes

每次迁移只移动一个领域，保持 API 和持久化格式不变。

### 8.2 Studio 拆分顺序

1. Task Activity
2. Workflow Run Detail
3. Agent inspection
4. Workspace review
5. Task composer execution controls

目标不是一次性框架重写，而是让后续功能必须进入明确 feature module。

## 9. Phase D：Compatibility、Provider 和效果评估

| ID | Priority | Status | Owner | 交付物 | 完成标准 | 依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| RS-P2-01 | P1 | Verification | Codex main | Legacy/fallback telemetry 清单 | inventory、owner、removal target、状态和 observation/removal gate 已持久化；剩余调用面继续观察覆盖率 | Phase A |
| RS-P2-02 | P1 | Not started | Unassigned | Compatibility 删除批次 | 一个发布观察窗为零后删除旧入口、字段和测试；历史记录仍可只读 | RS-P2-01 |
| RS-P2-03 | P2 | Verification | Codex main | Subagent Provider 统一 seam | spawn、followup、interrupt、list、capabilities 一致；不产生第二状态机 | RS-P1-04, RS-P1-05 |
| RS-P2-04 | P2 | Done | Codex main | Direct vs Delegated vs Workflow 效果评估 | 成功率、返工、耗时、token、介入和退出原因可比较；默认 observe-only，不自动改路由 | RS-P0-06 |
| RS-P2-05 | P2 | Deferred | Unassigned | Auto routing 数据驱动调优 | 只有 RS-P2-04 有足够真实样本后才能开始 | RS-P2-04 |
| RS-P2-06 | P2 | Done | Codex main | Workflow Template export/import/derive-from-shared | Portable export strips workspace/provider secrets; import creates draft; shared derivation enforces active share and Workspace authorization | RS-P1-04 |

### 9.3 2026-08-28 / Residual verification / Codex main

- Status：Verification（重启/恢复已完成；兼容性窗口和真实 Provider 仍未满足 Done）。
- Completed：修复 process/recovery smoke 在 Node 22 子进程中缺失 `--experimental-sqlite` 的入口问题；新增隔离 compatibility observation smoke 和可重复的跨进程 restart endurance runner。
- Files：`scripts/runtime-worker-process-restart-smoke.mjs`、`scripts/runtime-worker-recovery-smoke.mjs`、`scripts/compatibility-observation-smoke.mjs`、`scripts/runtime-worker-restart-endurance-smoke.mjs`、`package.json`。
- Tests：process restart smoke PASS；Docker recovery smoke PASS；11 轮跨进程重启、62.6s、每轮 accepted → progress → handoff → waiting_human → completed 且 `resumed=true`；`npm run check:release` 9/9 PASS。
- E2E evidence：[Phase D residual verification](./evidence/phase-d-independent-review-20260828-r2/regression-report.md)。
- Metrics：隔离 compatibility observation smoke 为 `0/30` 天、post-cutover reads `0`、backup/restore rehearsal 已记录、removal gate `false`；生产 durable observation window 尚未启动。Direct/Delegated/Workflow 样本均为 0，`routing_policy=observe_only`；live acceptance 五个 lane 均未选择，外部请求数 0。

### 9.4 / Workflow Template transfer / Codex main

- Status：Done。
- Completed：新增模板 portable export/import/derive-from-shared 路由；导入默认 draft，导出移除 Workspace、Agent binding 和 Provider/runtime secret 字段；共享模板支持 source Workspace 受限的 template pointer 解析。
- Files：`services/control-plane/src/template-store.ts`、`services/control-plane/src/app.ts`、`services/control-plane/src/types.ts`、`services/api-gateway/src/app.ts`、`openapi/control-plane.openapi.yaml`、`packages/shared-types/src/generated/control-plane.ts`、`services/control-plane/test/template-transfer.test.ts`。
- Evidence：[Workflow Template transfer closure](./evidence/workflow-template-transfer-20260830.md)。
- Risks：真实 Provider/evaluator 未获授权；隔离 fixture 没有真实路由样本；本轮跨进程 runner 不等同于 Docker Worker 长时 SIGKILL endurance；legacy readers 不得删除。
- Next：保持观察窗运行并收集真实 Direct/Delegated/Workflow 样本；若用户明确授权并提供预算，再运行指定 Provider/evaluator；另行安排 Docker SIGKILL 长时耐久。

### 9.5 / Compatibility telemetry inventory closure slice / Codex main

- Status：Verification；生产 durable observation window 尚未启动，因此 RS-P2-01 不标记 Done。
- Completed：新增 inventory completeness gate，校验 8 类 legacy kind 的唯一性、owner、read surface、removal target、removal target version 和 status；持久 telemetry 中出现未知 event kind 时 removal gate 保持关闭。补齐 execution ref 对 `openclaw_task_id` / `openclaw_session_id` 的读取登记、Agent runtime 与 DAG 编译工具 alias 登记，以及模板 `agent_profile_bindings` 丢弃读取登记。
- Files：`services/control-plane/src/legacy-compatibility-telemetry.ts`、`services/control-plane/src/execution-ref.ts`、`services/control-plane/src/run-plan-store.ts`、`services/control-plane/src/agent-runtime-store.ts`、`services/control-plane/src/orchestration-protocol.ts`、`services/control-plane/src/template-store.ts`、`services/control-plane/test/legacy-compatibility-telemetry.test.ts`。
- Tests：telemetry 定向测试 4/4；Agent DAG routing/orchestration/runtime 定向回归 123/123；Control Plane 全量 `npm test` 通过；根级 `npm run check` 通过（OpenAPI 319/319、文档 169 个 Markdown 文件、既有 Studio/Desktop checks）。
- Evidence：[Compatibility telemetry inventory closure](./evidence/compatibility-telemetry-inventory-20260831.md)。
- Risks：legacy readers 和 fields 仍不得删除；30 天零读取观察窗、真实 Provider/evaluator、Docker SIGKILL endurance、关系化生产 cutover 仍未授权或未满足条件；Direct/Delegated/Workflow 真实样本仍为 0，routing 继续 `observe_only`。
- Next：在获授权的 durable observation window 中持续采集读取事件；只有达到零读取、备份恢复和历史只读迁移门槛后，才评估 RS-P2-02 删除批次。

### 9.6 / Subagent Provider unified seam local slice / Codex main

- Status：Verification；本地 seam、Native adapter、batch/synthesis 收口、Codex Provider acceptance 和回归已完成，Anthropic evaluator 与生产观察仍未执行。
- Completed：新增 `SubagentProvider` 的 `spawn`、`followup`、`interrupt`、`list`、`capabilities` 生命周期接口；`AgentDagSubagentProvider` 复用现有 AgentDag、AgentTask、AgentMessage、AgentRun 和 `AgentDagRunner`，不创建第二套持久状态机。单任务 `delegate_task` 和批量 `delegate_batch` 在 app 运行时均通过该 adapter 创建 DAG/task；batch 的多个 sibling 与 `all` join synthesis 在一次 Provider spawn 请求中写入同一个 canonical DAG；follow-up 以幂等 `task.steer` 写入 Task context，并让同一 DAG 恢复执行；pause interrupt 保持可恢复，cancel 仍显式可选；子 Agent 不得创建顶层 Workflow；能力投影只返回 capability IDs 和运行时限制，不返回 Provider secrets。
- Files：`services/control-plane/src/subagent-provider.ts`、`services/control-plane/src/agent-dag-runner.ts`、`services/control-plane/src/conversation-tools.ts`、`services/control-plane/src/app.ts`、`services/control-plane/test/subagent-provider.test.ts`、`services/control-plane/test/agent-orchestration.test.ts`。
- Tests：Provider focused tests 6/6；Provider + Agent DAG orchestration 回归 94/94；Runtime Worker Provider adapter/harness 回归 22/22；Control Plane `npm test` 和 `npm run check` 通过；Codex app-server live acceptance 1/1（native evidence 9、tool call/result correlation verified、usage available）；Kimi live acceptance attempted twice but failed in the Windows CLI process before parseable native evidence；兼容性 smoke backup/restore 通过但 observation 为 0/30；`git diff --check` 通过。
- Evidence：[Subagent Provider unified seam local verification](./evidence/subagent-provider-seam-20260831.md)。
- Risks：Anthropic evaluator 尚未执行；Kimi CLI 1.39.0 Windows lane 尚未通过；生产仍没有跨 Provider 样本；兼容性 fallback 仍保留给未注入 app runtime 的隔离调用方。当前实现不改变真实 routing，RS-P2-04 仍保持 `observe_only`。
- Next：补 evaluator acceptance、启动并持续生产 observation window，收集真实 Direct/Delegated/Workflow 样本；完成前不将 RS-P2-03 标记 Done。

### 9.1 Compatibility 候选

- incremental dag_create / dag_add_task
- direct AgentDag creation compatibility API
- legacy Workflow runner
- old dag_draft / agent_profile fields
- OpenClaw compatibility DTO 和 execution-adapter reads
- 重复的 Run、Conversation 和 DAG Timeline projection

删除前必须证明：

1. 新写入已停止。
2. telemetry 在约定观察窗为零。
3. 历史记录有只读迁移或版本化 reader。
4. Studio、Desktop、CLI 和 API Gateway 无调用。
5. 删除后完整回归通过。

### 9.2 2026-08-27 / Phase D independent review follow-up / Codex main

- Status：本轮五项 follow-up 已完成；兼容性删除和自动路由仍按观察门禁推进。
- Completed：完成 Studio Task Composer 的 model/store/view/controller 拆分；增加 Task Activity、Task Composer、Workspace Review feature 样式层并修复桌面遮挡与 header 裁切；明确 AgentDag 为业务编排权威、RuntimeEngine 为 Worker dispatch seam；为 Docker Worker 增加 read-only rootfs、受限 `/tmp` tmpfs 和可配置网络；补齐 compatibility inventory/removal target 与 Direct/Delegated/Workflow observe-only 效果评估 API。
- Files：`apps/studio/src/task-composer-*.js`、`apps/studio/src/styles/{task-activity,task-composer,workspace-review}.css`、`services/control-plane/src/execution-authority.ts`、`execution-effectiveness.ts`、`legacy-compatibility-telemetry.ts`、`services/control-plane/src/node-provisioner.ts`、`scripts/runtime-worker-docker-smoke.mjs` 及相关测试。
- Tests：Studio `npm run check` 349/349；Composer/primary-path 定向 14/14；Control Plane `npm run check`；runtime/compatibility/security 定向 28/28；真实 Docker smoke 两节点、61 events、10 evidence、2 handoffs、2 artifacts、replay verification pass；`git diff --check`。
- E2E evidence：[Phase D independent review implementation](./evidence/phase-d-independent-review-20260827-r1/regression-report.md)。
- Metrics：Docker smoke 终态 `completed` 且 `settled=true`；`active_jobs=0`、`active_leases=0`、`connected_workers=0`；事件序列 1-61 无缺口。
- Risks：live Provider/evaluator 和长时 restart endurance 未运行；默认网络仍为 `bridge`，生产需设置专用且具备出网控制的 `MY_MATE_RUNTIME_WORKER_NETWORK`；RuntimeEngine 与 legacy Run reader 保留为兼容路径。
- Next：继续 RS-P2-01 的真实调用面观察窗和删除 gate；积累 RS-P2-04 真实样本后再评估路由调优，RS-P2-05 在此之前保持 Deferred。

## 10. 性能与产品验收指标

### 10.1 大型 Session

使用至少 1M 累计 token、500 条消息和 1,000 条 AgentRun events 的 fixture 或真实 Session：

| 指标 | Gate |
| --- | ---: |
| Task 冷导航可交互 | 小于等于 3 秒 |
| include=summary payload | 小于等于 150 KiB |
| Workflow Run 列表 p95 | 小于等于 500 ms |
| Activity 展开到可读 p95 | 小于等于 1 秒 |
| Agent inspection 冷加载 p95 | 小于等于 1 秒 |
| 首屏消息 | 最近 12 条 |
| 历史消息、事件、Outputs | cursor 分页 |

性能测试必须报告 Server-Timing 或等价分项，证明没有扫描完整消息和事件历史。

### 10.2 生命周期

| 指标 | Gate |
| --- | ---: |
| 一次 DAG 触发对应 Activity 项 | 恰好 1 |
| Retry 后逻辑节点数量变化 | 0 |
| Run 终态数量 | 恰好 1 |
| terminal 后 active lease | 0 |
| terminal 后 in_progress idempotency | 0 |
| 无进展重试 | 在预算内退出 |
| 子 Agent 忽略 abort | deadline 后进入明确终态 |

### 10.3 产品理解成本

- 默认 Task 页面不显示 raw ID、JSON、binding snapshot 或内部 event type。
- Direct Task 不生成虚假的 Workflow 标签。
- Workflow 默认显示目标、进度、结果和 Next Action。
- 技术 Timeline、Attempts、工具和 evidence 只在详情中出现。
- 同一阻塞状态不同时出现多个相互竞争的 CTA。

## 11. E2E Release Gate

RS-P0-06 必须覆盖：

| 场景 | 必须断言 |
| --- | --- |
| Direct normal completion | 不创建 Workflow Run；结果唯一 |
| Temporary manager-worker delegation | Main Agent 保留最终回答；子 Agent 可追踪但不伪装持久 DAG |
| Parallel Workflow | 分支并发、join 一次、节点卡数量稳定 |
| Pipeline Workflow | 上下游顺序和输出传递正确 |
| Human Gate | waiting_human、唯一 Gate、resolve 后同一 Run 恢复 |
| Reviewer accepted | verdict、结果和最终 summary 闭环 |
| Reviewer rework | Attempt 增加但逻辑节点不增加 |
| Transient retry | backoff、最大次数、同一 lifecycle |
| Terminal failure | 明确失败原因，不继续生成节点 |
| Cancellation | 停止 backoff、释放 lease、无迟到状态覆盖 |
| Process restart | 恢复或 fail closed，不能重复副作用 |
| Workspace conflict | apply_failed，重放原错误，无永久 in_progress |
| Large Session | 首屏、Activity、Agent detail 达到性能 gate |

每轮证据目录至少包含：

- manifest.json
- evidence.json
- timing.json
- invariant-report.json
- 关键阶段截图
- regression-report.md

## 12. 第一实施批次

### Batch A：Projection Contract

范围：

- 定义 WorkflowRunSummary、WorkflowNodeSummary 和 TaskActivityEvent。
- 编写纯 projection 函数，从现有记录构建结果。
- 先覆盖 completed、running、waiting_human、review rework 和 failed retry fixtures。
- 不改 Studio，不改持久化格式，不迁移数据。

验收：

- 纯函数测试覆盖状态矩阵。
- 相同输入得到稳定顺序和 stable lifecycle key。
- 历史 sibling DAG 不进入当前 Run。
- retry 不增加 node summary 数量。

### Batch B：Read API

范围：

- Session 下 Workflow Run list。
- 单个 Workflow Run detail。
- Attempt/Event cursor。
- Server-Timing 和查询扫描断言。

验收：

- 大型 Session list 不读取完整消息、reasoning 或 tool output。
- Summary payload 和 p95 达标。
- stale response 不能覆盖当前 Session。

### Batch C：Studio Activity

范围：

- active Workflow Run 优先。
- 历史 Run compact card。
- 点击按需加载 Workflow、Agent、Outputs 和 Workspace。
- 唯一结果和 Next Action。

验收：

- 浏览器 E2E 覆盖 running、completed、waiting、failed 和历史多轮。
- Retry、Reviewer rework 不重复节点。
- 初次打开 Task 不主动加载所有历史 Run detail。

### Batch D：Lifecycle Audit

范围：

- Run terminal convergence。
- startup audit。
- invariant-report。
- Release Gate 场景自动化。

验收：

- 任何未收口状态都产生明确错误码、Owner 和 remediation。
- 不自动重放未知是否已执行的副作用。
- 进程中断、重复点击和重复请求验证通过。

## 13. 暂缓和禁止项

以下任务不进入 Phase A-C：

- 新 DAG node type
- 任意 runtime cycle
- 无界 reflection loop
- 第二套 Agent 或 Workflow Runtime
- 新 Task Settings 一级选项
- n8n 式 integration marketplace
- 面向用户的 DAG Contract 编辑器
- 大规模 Studio UI 重写
- 在没有效果数据前继续增加 Auto routing 规则

如确需提前，必须在 Decision Log 中记录用户价值、替代方案、范围和对当前 Gate 的影响。

## 14. Decision Log

| Date | Decision | Reason | Impact |
| --- | --- | --- | --- |
| 2026-08-16 | 保留单一 Native Agent Runtime | My Mate 已有完整持久 DAG 和治理闭环 | 外部 Harness 只能作为 Provider/Capability |
| 2026-08-16 | WorkflowRunSummary 是投影，不是新状态机 | 避免继续增加同义对象 | 从现有 AgentDag 和关联记录重建 |
| 2026-08-16 | Task Activity 一轮 Workflow 一项 | 用户需要独立历史结果，retry 属于内部生命周期 | Studio 按 Run 展示、详情懒加载 |
| 2026-08-16 | 生命周期收口优先于扩功能 | 已出现 in_progress 遗留和重复 Timeline 问题 | Phase A 是 P0 |
| 2026-08-16 | SQLite 默认化排在投影稳定之后 | 先固定查询契约，再切存储 | Phase B 不与 Phase A 混做 |
| 2026-08-16 | 模块化采用逐领域抽离 | worktree 很脏且 app.ts/app.js 高冲突 | 禁止大重写 |
| 2026-08-16 | Change Set 热路径先建 Session 内存索引 | 基线证明每个 Workflow 请求都重读全量 Change Set | cold build 扫描一次；warm query 只读当前 Session，持久索引留给 RS-P1-03 |
| 2026-08-16 | SQLite 默认值按数据根状态选择 | 直接覆盖旧安装会把半迁移故障带到所有会话 | fresh install 用 SQLite；legacy 保持 file-json，Desktop 受控自动迁移 |
| 2026-08-16 | 自动迁移失败回退 file-json | 可用性不能依赖一次不可恢复的启动迁移 | 恢复 SQLite 迁移前值，保留旧 JSON，health 暴露 `migration_incomplete` |
| 2026-08-17 | retention 默认永久保留 canonical records | 自动删除 Session、DAG、message、event 或 result 会破坏审计与历史回放 | compaction 只处理明确可重建索引、超期 `.tmp` 和空目录 |
| 2026-08-17 | health 只读取最近 maintenance sample | 容量递归扫描不能进入高频健康检查热路径 | status/check/rebuild/compact 显式采样并持久化最近结果 |

## 15. 更新记录模板

### 2026-08-18 / Phase C RS-P1-05 Batch 3 / Codex main

- Status：Batch 3 Done；`RS-P1-05` 继续 In progress。
- Completed：从 `apps/studio/src/app.js` 抽出 Workspace Change Set review / Diff preview 的 store、controller、view；统一 Change Set/file selection、Artifact cache、Diff request identity、Task modal transient state、Desktop IPC / HTTP fallback、稳定幂等键和 apply/reject 错误恢复；保留现有 DOM action、API、XLSX table preview 和跨 Task 清理。
- Files：`apps/studio/src/workspace-review-store.js`、`workspace-review-controller.js`、`workspace-review-view.js`、`app.js`、`scripts/check.mjs`、Workspace review 单元/UI 测试和本批 evidence。
- Tests：Studio full check 337/337；Workspace review 定向测试 15/15；四个 Studio 文件语法检查、interaction smoke、DAG layout check、scoped `git diff --check` 均通过。
- E2E evidence：[Phase C RS-P1-05 Workspace Review](./evidence/phase-c-studio-workspace-review-20260817-r1/regression-report.md)。
- Browser：Task review、XLSX table、文本/独立 Diff、文件切换、跨 Task modal cleanup、apply、重复点击保护、reject 受控故障和同 Change Set Retry 闭环通过；最终两条 Change Set 分别 `applied` / `rejected`，新浏览器页 error/warn 为 0。
- Metrics：Change Set detail cold 138.76 ms；warm median 8.40 ms（7 samples）。
- Risks：1280x720 下展开的 Task activity drawer 会覆盖中心 Decision band 右侧 action 命中区，Task review modal 的标题操作行也会裁切 `Save to workspace` 右侧；收起 drawer 后 Workspace review 链路正常。本批不修改样式，转入 `RS-P1-06` 做 feature style 和桌面/窄屏视觉回归。
- Next：继续 `RS-P1-05` 的 Task composer execution controls；随后进入 `RS-P1-06` 样式按 feature 分层，并先关闭 drawer 遮挡风险。

### 2026-08-17 / Phase C RS-P1-05 Batch 2 / Codex main

- Status：Batch 2 Done；`RS-P1-05` 继续 In progress。
- Completed：从 `apps/studio/src/app.js` 抽出 Agent inspection 的 store、controller、view；统一 DAG/node/tab/request/SSE 状态，保留 inspection 懒加载、event 去重排序、terminal 收口、Human Gate、Conversation/Outputs、Open full task 和跨 Task 清理；新增可恢复 Retry，并以 request identity 阻止旧响应覆盖新选择。
- Files：`apps/studio/src/agent-inspection-store.js`、`agent-inspection-controller.js`、`agent-inspection-view.js`、`app.js`、`scripts/check.mjs`、Agent inspection / identity / gate / disclosure / workspace rail 测试，以及本批 evidence。
- Tests：Studio full check 328/328；Agent inspection 及相关定向测试 37/37；新模块和 `app.js` 语法检查、smoke check、DAG layout check、`git diff --check` 均通过。
- E2E evidence：[Phase C RS-P1-05 Agent Inspection](./evidence/phase-c-studio-agent-inspection-20260817-r1/regression-report.md)。
- Browser：historical Conversation/Outputs、active `Working + Live` SSE、Human Gate 可见、Open full task、Control Plane 故障错误态和同 DAG/node Retry 恢复通过；最终 browser error/warn 为 0。
- Metrics：historical Agent 点击到 drawer 289 ms；inspection HTTP 首次 133.59 ms，warm median 10.01 ms，5578 bytes。
- Risks：本批未修改 DAG lifecycle、Control Plane、持久化格式和样式；Open full task 夹具的 child Session 与 parent Session 相同，只验证 drawer 清理和路由入口，不代表跨 Session 数据迁移。
- Next：继续 `RS-P1-05` 的 Workspace review，再拆 Task composer execution controls；全部稳定后进入 `RS-P1-06` 样式按 feature 分层。

### 2026-08-17 / Phase C RS-P1-05 Batch 1 / Codex main

- Status：Batch 1 Done；`RS-P1-05` 继续 In progress。
- Completed：从 `apps/studio/src/app.js` 抽出 Task Activity / Workflow Detail 的 store、controller、view；保留 summary 快速路径、按需 detail 请求、Agent event 分页/去重/cursor、Session stale guard、Human Gate 和 Agent inspection 入口；未修改 DAG lifecycle、持久化格式或样式。
- Files：`apps/studio/src/task-activity-store.js`、`task-activity-controller.js`、`task-activity-view.js`、`app.js`、`scripts/check.mjs`、Task Activity / disclosure / workspace rail 测试，以及新增 store/controller/UI 测试。
- Tests：Studio full check 323/323；新增及相关定向测试 35/35；四个 Studio 模块 `node --check` 通过；错误断言迁移后已更新。
- E2E evidence：[Phase C RS-P1-05 Studio Activity](./evidence/phase-c-studio-activity-20260817-r1/regression-report.md)。
- Browser：active-first Activity、同名历史 DAG 独立详情、按需 drawer、Human Gate、Agent work、Outputs、filter/disclosure 状态和故障 Retry 闭环通过；最终 browser error/warn 为 0。
- Metrics：Workflow Detail 点击到 drawer 296 ms；HTTP detail 首次 183.39 ms，warm median 44.37 ms，129732 bytes。
- Risks：本批只完成 Task Activity / Workflow Detail；Agent inspection、Workspace review、Composer controls 和 feature styles 仍待后续批次；本批夹具不是 1M token 大 Session 基线。
- Next：继续 `RS-P1-05` 的 Agent inspection、Workspace review、Composer controls 分层；完成后进入 `RS-P1-06` 样式按 feature 分层。

### 2026-08-17 / Phase C RS-P1-04 Batch 4 / Codex main

- Status：Done；`RS-P1-04` complete。
- Completed：抽出 AgentRun/AgentDag resumable SSE、AgentDag state-edit、Human Gate resolve、fork/aggregate、run/cancel/pause/resume/retry 和 retired mutation 410 compatibility routes；保留 durable cursor、heartbeat/断连清理、workspace fail-closed、审计 metadata、幂等 fork、terminal/Human Gate guard 与 fire-and-forget 行为；补齐 Gateway/Studio AgentDag SSE 和 mutation proxy 映射。
- Files：`services/control-plane/src/routes/agent-event-stream-routes.ts`、`agent-dag-state-edit-routes.ts`、`agent-dag-gate-routes.ts`、`agent-dag-recovery-routes.ts`、`agent-dag-run-control-routes.ts`、`agent-dag-compatibility-routes.ts`、`app.ts`、四个 route 测试、`services/api-gateway/src/app.ts`、Gateway 测试、`apps/studio/server.mjs` 和 Phase C evidence。
- Tests：Batch 4 route 6/6；Agent runtime/query 定向集 12/12；核心 DAG 集成 127/127；Control Plane full suite exit 0 + TypeScript check；Gateway 48/48 + TypeScript check；`git diff --check`。
- E2E evidence：[Phase C RS-P1-04 Batch 1-4](./evidence/phase-c-session-query-routes-20260817-r1/regression-report.md)。
- Browser/API：Studio 会话、Task Activity、Human Gate、Agent work/Outputs 正常；页面 error/warn 为 0；AgentDag SSE 经 Studio/Gateway 15 秒 heartbeat 闭环；8 个 POST route probe 均返回 Control Plane domain error，`route_not_found` 为 0。
- Risks：本批没有修改持久化模型；浏览器夹具使用已有 waiting_human DAG，不通过 UI 消耗 Gate；Control Plane 其余 Workspace/Registry/Governance/Memory routes 和 Studio 模块化属于后续 Phase C 项，不回开 `RS-P1-04`。
- Next：`RS-P1-05`，按 Task Activity / Workflow Detail feature controller -> store -> view 的顺序拆分 Studio，先建立独立 model/render tests，再处理 `RS-P1-06` 样式分层。

### 2026-08-17 / Phase C RS-P1-04 Batch 3 / Codex main

- Status：Done for Batch 3；RS-P1-04 继续 In progress。
- Completed：抽出 AgentRun list/inspection/events 和 AgentDag list/detail/grid/events/evidence/state-edits/gates 非流式只读 routes；保留 workspace 隔离、父子 DAG 展开、reduce-only Run 排除和 bounded sequence cursor；修复 API Gateway 遗漏 AgentDag events/evidence/state-edits GET 映射的问题。
- Files：`services/control-plane/src/routes/agent-run-query-routes.ts`、`agent-dag-query-routes.ts`、`app.ts`、两个 route 独立测试、`services/api-gateway/src/app.ts`、Gateway 测试和 Phase C evidence。
- Tests：AgentRun route 3/3；AgentDag route 4/4；Agent runtime 定向集成 113/113；Control Plane full suite exit 0；Control Plane TypeScript check；Gateway 48/48 + TypeScript check；浏览器 AgentDag/Evidence 回归；页面 error/warn 日志为空。
- E2E evidence：[Phase C RS-P1-04 Batch 1-3](./evidence/phase-c-session-query-routes-20260817-r1/regression-report.md)。
- Metrics before/after：AgentDag cursor cold/next 145.67/9.86 ms；detail 11.38 ms；events/evidence/state-edits/gates 6.74/6.46/6.31/6.19 ms；AgentRun 空页 5.67 ms。
- Risks：AgentRun/AgentDag SSE 和 Gate/state-edit/fork/aggregate/run-control mutations 仍在 `app.ts`；AgentRun 非空浏览器样本由真实集成测试覆盖，隔离浏览器夹具只有空 AgentRun 页。
- Next：RS-P1-04 Batch 4，先抽 AgentRun/AgentDag SSE stream，再按 state-edit -> Gate resolve -> fork/aggregate -> run-control 的副作用风险顺序迁移 mutation routes。

### 2026-08-17 / Phase C RS-P1-04 Batch 2 / Codex main

- Status：Done for Batch 2；RS-P1-04 继续 In progress。
- Completed：把 Session-scoped Workflow Run list/detail/events/attempts/outputs 五个只读 GET handler 迁入独立 `workflow-run-query-routes.ts`；保留 active-first cursor、Session/run 归属、lifecycle audit、Task Activity sequence、compatibility fields、AgentRun events endpoint 和 cursor 错误码。
- Files：`services/control-plane/src/routes/workflow-run-query-routes.ts`、`services/control-plane/src/app.ts`、`services/control-plane/test/workflow-run-query-routes.test.ts` 和 Phase C evidence。
- Tests：route 独立测试 4/4；Workflow query/projection 集成回归 10/10；Control Plane TypeScript check；浏览器 active/historical Run 回归；页面 error/warn 日志为空。
- E2E evidence：[Phase C RS-P1-04 Batch 1-2](./evidence/phase-c-session-query-routes-20260817-r1/regression-report.md)。
- Metrics before/after：Workflow cursor cold/next page 166.45/15.03 ms；active detail 15.23 ms；events 14.00 ms；attempts/outputs 空页 9.90/10.48 ms。
- Risks：本批没有迁移 AgentDag mutation/lifecycle handler；Workflow detail 仍保留兼容字段，待 consumer telemetry 允许后在 Phase D 删除。
- Next：RS-P1-04 Batch 3，拆 AgentRun/AgentDag 只读 inspection routes，再按 mutation 风险分组迁移 Gate/state-edit/run-control lifecycle routes。

### 2026-08-17 / Phase C RS-P1-04 Batch 1 / Codex main

- Status：Done for Batch 1；RS-P1-04 继续 In progress。
- Completed：把 Session list/detail/messages 三个只读 GET handler 迁入独立 `session-query-routes.ts`；通过显式 dependency 注入复用 summary、workspace、checkpoint 和 storage domain；保留 projection、run 归属、bounded message cursor、cache header、`Server-Timing`、错误码和响应结构。
- Files：`services/control-plane/src/routes/session-query-routes.ts`、`services/control-plane/src/app.ts`、`services/control-plane/test/session-query-routes.test.ts` 和 Phase C evidence。
- Tests：route 独立测试 3/3；Session/Workflow/Checkpoint 集成回归 18/18；Control Plane full suite exit 0；Control Plane TypeScript check；`git diff --check`。
- E2E evidence：[Phase C RS-P1-04 Batch 1](./evidence/phase-c-session-query-routes-20260817-r1/regression-report.md)。
- Metrics before/after：隔离 SQLite 样本 summary 连续 5 次中位 25.45 ms；recent/cursor messages 10.68/10.06 ms；summary 不内联消息正文并保留 2 个 Workflow Run 摘要。
- Risks：本批没有覆盖百万 token 大 Session 新基线；active Run 的短时 cache 遇到 storage revision 变化会 fail-closed 重建；`app.ts` 仍包含 Workflow Run、AgentDag lifecycle 和 mutation route。
- Next：RS-P1-04 Batch 2，按 Workflow Run query -> AgentDag lifecycle 的顺序继续抽取，只迁移 handler 和显式依赖，不同时修改 Studio 或持久化模型。

### 2026-08-17 / Phase B RS-P1-03 / Codex main

- Status：Done；Phase B complete。
- Completed：Workflow Run 批量预取；Session message newest-first summary；AgentDag、AgentRun 和 Change Set 列表 opaque cursor；6 类 derived index consistency/rebuild；容量阈值与 health maintenance sample；canonical-safe retention/compaction；5 个运维命令。
- Files：`services/control-plane/src/storage-derived-index-maintenance.ts`、`storage-lifecycle-policy.ts`、`storage-maintenance-cli.ts`、`storage-list-pagination.ts`、`storage-backend.ts`、`agent-runtime-store.ts`、`runtime/workspace-change-set.ts`、`session-message-store.ts`、`workflow-run-projection.ts`、`app.ts`、OpenAPI、shared types 和定向测试。
- Tests：Control Plane full suite exit 0；Control Plane/shared types TypeScript check；Studio 318/318；Change Set 17/17；AgentRun/index 6/6；Storage governance 定向回归 14/14；`git diff --check`。
- E2E evidence：[Phase B RS-P1-03 Storage Governance](./evidence/phase-b-storage-governance-20260817-r1/regression-report.md)。
- Metrics before/after：隔离 SQLite 样本 health 110.19 ms；Workflow cursor 两页 13.53/16.39 ms；active detail 18.40 ms；6 类索引 rebuild 前后均 `ok`；compaction `dry_run=true` 且 `canonical_records_protected=true`。
- Risks：浏览器夹具未生成非空 AgentRun 页，非空 AgentRun cursor 由定向测试覆盖；file-json 仅保留为显式开发/恢复路径；自动 maintenance 调度仍未启用。
- Next：Phase C `RS-P1-04`，按 Session query route -> Workflow Run/AgentDag lifecycle route 的顺序拆分 Control Plane。

### 2026-08-16 / Phase B RS-P1-02 / Codex main

- Status：Done。
- Completed：fresh install 默认 SQLite；旧数据识别；Desktop 受控自动迁移；schema-v2 source/backup/target digest；失败恢复；显式 rollback；health 迁移状态；Node 22 helper fallback 和 Desktop 进程内 SQLite。
- Files：`services/control-plane/src/storage-backend.ts`、`services/control-plane/src/storage-migration-cli.ts`、`services/control-plane/src/app.ts`、`apps/desktop/src/service-supervisor.cjs`、启动脚本和定向测试。
- Tests：Storage/migration/metrics 21/21；fresh-install/migration lifecycle E2E 3/3；Desktop supervisor 15/15；Desktop full check 79/79；Control Plane TypeScript check；Control Plane full suite exit 0。
- E2E evidence：[RS-P1-02 SQLite migration gate](./evidence/phase-b-sqlite-default-migration-20260816-r1/regression-report.md)。
- Metrics before/after：新安装 health 直接报告 `sqlite + fresh_install + in-process`；旧安装迁移后重启为 `sqlite + migration_complete`；rollback 后为 `file-json + migration_rolled_back`。
- Risks：Node 22.12 无启动参数时 fallback 子进程性能较低；schema-v1 完成记录不可自动 rollback；compatibility 仍保留。
- Next：RS-P1-03 索引 rebuild/consistency、retention、compaction 和容量告警。

### 2026-08-16 / Phase B RS-P1-01 / Codex main

- Status：Done。
- Completed：file-json / SQLite 双后端 1M-token fixture 基线；AsyncLocalStorage 查询指标；HTTP `Server-Timing` / scan header；SQLite Node descending cursor 回归；Session Change Set warm index。
- Files：`services/control-plane/src/storage-query-metrics.ts`、`services/control-plane/src/storage-backend.ts`、`services/control-plane/src/runtime/workspace-change-set.ts`、`services/control-plane/scripts/storage-hot-path-baseline.ts`、定向测试和 API 接线。
- Tests：Control Plane TypeScript check；Control Plane full suite exit 0；storage metrics、Session Change Set index、Workflow history/lifecycle、Workspace Change Set 定向回归 25/25。
- E2E evidence：[Phase B hot-path baseline](./evidence/phase-b-hot-path-baseline-20260816-r2/regression-report.md)；[Change Set index before/after](./evidence/phase-b-hot-path-baseline-20260816-r2/before-after-change-set-session-index.md)。
- Metrics before/after：file-json Workflow list p95 266.39 → 120.34 ms，detail 252.51 → 123.63 ms，Activity 334.39 → 225.59 ms；SQLite 对应改善 50.0%–59.3%。
- Risks：file-json paged list 仍物理遍历整个目录；Workflow Run list 对同一 Session 重复查 aggregation summary；SQLite Node helper 在 Node 22.12 仍需要 `--experimental-sqlite`。
- Next：RS-P1-02 默认 SQLite 的 fresh-install、迁移、校验、回滚门禁；切换默认值前先解决 Node helper 启动兼容性。

### 2026-08-16 / Phase A / Codex main

- Status：Done（RS-P0-01 至 RS-P0-06）。
- Completed：只读 Workflow Run/Event 投影；Session Run list/detail/events/attempts/outputs API；Studio active-first 和详情懒加载；lifecycle startup/detail audit；waiting_human finished-at 审计语义修正。
- Files：`services/control-plane/src/workflow-run-projection.ts`、`services/control-plane/src/workflow-lifecycle-audit.ts`、`services/control-plane/src/types.ts`、`services/control-plane/src/app.ts`、`services/api-gateway/src/app.ts`、`apps/studio/src/app.js`、`apps/studio/src/task-timeline-model.js` 及定向测试。
- Tests：Control Plane full suite exit 0；Control Plane TypeScript check；Studio 318/318 + smoke；Gateway 48/48 + TypeScript check；lifecycle audit 5/5。
- E2E evidence：[Phase A Workflow Run E2E](./evidence/phase-a-workflow-run-e2e-20260816-r1/regression-report.md)。
- Metrics before/after：本轮专用 fixture 的 summary 为 71,938 bytes；Workflow Run list 中位 34.52 ms、最大 36.55 ms；active detail 中位 43.73 ms。完整数据见 [timing.json](./evidence/phase-a-workflow-run-e2e-20260816-r1/timing.json)。
- Risks：file-json 的百万级历史扫描与默认存储切换仍属于 Phase B；Phase A 没有自动修复未知副作用残留，继续 fail-closed。
- Next：RS-P1-01 Event hot-path query baseline。

每次推进在本节顶部追加：

### YYYY-MM-DD / Batch / Owner

- Status：
- Completed：
- Files：
- Tests：
- E2E evidence：
- Metrics before/after：
- Risks：
- Next：

## 16. 下一动作

Phase B 的 RS-P1-01 至 RS-P1-03 已全部完成。Phase C 的 RS-P1-05、RS-P1-06 已完成；`RS-P1-04` 的已迁移 route batches 已完成，但 app.ts 仍未达到“只组装依赖”的验收标准，因此保持 In progress，不能将整个 Control Plane 拆分宣布完成。

Phase D follow-up slice 的五项实现已完成并记录在 §9.2；残余验证记录在 §9.3。隔离兼容性 smoke 已验证门禁读数（0/30 天），但生产 durable observation window 尚未启动；真实 Provider/evaluator 因未获授权保持 skipped，跨进程重启已完成 11 轮受控耐久；在真实样本和门禁达到阈值前保持 `routing_policy=observe_only`，不自动改路由，也不删除 legacy reader。

### 2026-08-29 / P0 workflow authority claim and fencing / Codex main

- Status：RS-P0-07 已完成本地实现与定向验证；生产 observation window、真实 Provider/evaluator 和 Docker SIGKILL endurance 仍按授权边界保持未执行。
- Completed：新增独立 `relational_workflow_authority_claims` 持久化表和 file-json `workflow-authority-claims` fallback；claim 以 `workspace_id + workflow_key` 唯一 active，按 owner/authority/target 重入幂等，fencing token 单调递增，过期 claim 可回收，旧 owner 的 heartbeat/release/assert 会被拒绝。AgentDagRunner 以 root Session workflow key 持有 `agent-dag-orchestrator` claim，RuntimeEngine 以 Run/Session workflow key 持有 `runtime-worker-dispatch` claim，二者不能并行调度同一逻辑 workflow。
- Files：`services/control-plane/src/workflow-authority-store.ts`、`services/control-plane/src/relational/workflow/schema.ts`、`services/control-plane/src/db/all-domain-schema-registrations.ts`、`services/control-plane/src/relational/workflow/primary-store.ts`、`services/control-plane/src/agent-dag-runner.ts`、`services/control-plane/src/runtime/runtime-engine.ts`、`services/control-plane/src/app.ts`、`services/control-plane/src/config.ts`、`services/control-plane/src/types.ts`、`services/control-plane/test/workflow-authority-store.test.ts`。
- Tests：authority store file-json 3 项、relational primary 1 项、过期接管与旧 owner fencing 通过；Control Plane TypeScript check 通过；此前全量 Control Plane、Studio、Desktop、Runtime Worker 定向回归保持通过。
- Risks：RuntimeEngine 的 legacy Run 仍是测试兼容入口；没有为历史 Run 强行回填 Session 关联，无法解析关联时使用 `run:<run_id>` 隔离 key；生产 cutover 只有在 `workflow:0019` 应用后才会启用 authority 表，否则 primary gate fail-closed。
- Next：在授权的真实 observation window 中采集 claim 冲突、过期接管与终态释放指标；满足零冲突/零残留门槛后再评估 RS-P2-02 compatibility 删除。

### 2026-08-29 / Mobile unified execution list and OpenAPI contract gate / Codex main

- Status：Completed for the authorized local slice；真实 Provider、Docker SIGKILL endurance、兼容性删除和关系化 cutover 仍未闭环。
- Completed：Mobile Runs 页现在并列消费 canonical Workflow 与 legacy Run，按更新时间合并排序并保留各自详情/控制入口；新增统一执行条目与跨两套状态词表的筛选纯函数及回归测试。OpenAPI 245 个操作全部补齐唯一 `operationId`，新增静态 OpenAPI operation inventory gate，防止后续新增 operation 漏出或重复生成客户端方法。
- Files：`apps/mobile/app/runs/index.tsx`、`apps/mobile/components/run-card.tsx`、`apps/mobile/lib/mobile-executions.ts`、`apps/mobile/test/mobile-executions.test.ts`、`scripts/check-openapi-operation-ids.mjs`、`openapi/control-plane.openapi.yaml`、`package.json`。
- Tests：Mobile 63/63 PASS + TypeScript check；OpenAPI operationId gate 245/245 PASS；`git diff --check`。
- Notes：`/api/mobile/runs` 继续作为 legacy-only compatibility contract，canonical Workflow 通过同页统一列表与 `/api/mobile/workflows` 可达；operationId 本轮采用稳定的 route-derived 命名，不改变现有请求/响应结构。
- Next：在明确架构决策后实现 per-workflow authority claim/fencing；继续保持真实 Provider/evaluator 与生产 observation window 未授权则不执行。

### 2026-08-29 / P0 reliability and CI follow-up / Codex main

- Status：Completed for the authorized local slice；真实 Provider、Docker SIGKILL endurance、兼容性删除和关系化 cutover 仍未闭环。
- Completed：Runtime Worker 增加出站消息 spool、重连后按序重放与 Hub event/evidence identity/sequence 校验；Provider capability 按凭据、Base URL 与命令探测，无法识别原生事件时发出 `degraded` evidence 并累加进程 telemetry；Direct 编排请求自动升级为 Auto 并持久化原因；Session 生命周期补齐真实 terminal 状态；CI 增加独立 type/test gate，Node 版本固定为 22.12.0，Express 4 与 `@types/express` 4、Node 22 类型对齐；Control Plane test runner 开启实验性覆盖率采集并报告失败文件。
- Tests：根级 `npm run check` PASS；Control Plane 全量 PASS；Runtime Worker 全量 PASS（1 个 live Provider 测试按未授权约束 skipped）；Studio 349/349 PASS；Desktop 79/79 PASS；`git diff --check` PASS。
- Notes：OpenAPI 仍有历史操作缺少 `operationId`，本批未进行全量机械命名，避免破坏现有契约；应单独安排契约清理与双向 route inventory gate。
- Next：启动生产兼容性 observation window，积累 Direct/Delegated/Workflow 真实样本；在明确授权和预算后运行真实 Provider/evaluator 与长时 Docker SIGKILL endurance；另行推进两套调度器归并和 OpenAPI operationId 清理。

### 2026-08-29 / canonical progress and Mobile dashboard follow-up / Codex main

- Status：Completed for the authorized local slice；真实 Provider、Docker SIGKILL endurance、兼容性删除和关系化 cutover 仍未闭环。
- Completed：Studio Task run book、Execution Center trigger、Task activity header 和 delegation panel 优先消费 `WorkflowRunSummary.progress`，节点明细仅作为展开诊断和缺失字段回退；保留 legacy step projection 兼容，并将 cancelled 从 failed 计数中分离。Mobile Home overview 改为统计 canonical Workflow 与兼容 Run，待审批/人工输入计数直接来自 Mobile Inbox（包含无 legacy Run 的 Workflow Gate），避免 canonical 工作流在手机端显示为零；新增 canonical Workflow 列表接口和 Home 最近工作流入口，并打通 API Gateway 代理。
- Files：`apps/studio/src/task-workspace-model.js`、`apps/studio/src/app.js`、`apps/studio/test/task-workspace-model.test.mjs`、`services/control-plane/src/app.ts`、`services/control-plane/test/app.test.ts`、`apps/mobile/app/home.tsx`、`apps/mobile/app/_layout.tsx`、`apps/mobile/lib/api.ts`、`services/api-gateway/src/app.ts`、`services/api-gateway/test/app.test.ts`、`openapi/control-plane.openapi.yaml`、`packages/shared-types/src/generated/control-plane.ts`。
- Tests：Studio Task workspace/model/UI 定向集 72/72 PASS；Control Plane Mobile canonical workflow 全量 app.test.ts 105/105 PASS；Mobile 61/61 PASS + TypeScript check；API Gateway canonical Mobile Workflow 定向测试 PASS + TypeScript check；根级 `npm run check` PASS。
- Notes：Mobile `/api/mobile/runs` 仍保留 legacy-only compatibility contract；canonical workflow 通过 Home focus/recent、Workflow list/detail 和 Inbox 可达，待后续 API 版本化后再移除遗留入口。
- Next：补齐 OpenAPI operationId 与 route inventory gate；随后在明确架构决策后实现 per-workflow authority claim/fencing，继续保持真实 Provider/evaluator 与生产 observation window 未授权则不执行。

### 2026-08-30 / lifecycle and contract gates follow-up / Codex main

- Status：Completed for the authorized local slice；生产 observation window、真实 Provider/evaluator、Docker SIGKILL endurance 和 compatibility removal 仍未闭环。
- Completed：将 `WorkflowRun`/`WorkflowNode` 状态与 terminal 集合纳入 shared `domain-lifecycle`，projection、lifecycle audit、Run evidence、rerun、trace 和 runtime recovery 改为从 lifecycle 派生；RuntimeEngine 对带 Worker job identity 的回调要求已有 authority claim，避免重启后晚到回调重新抢占 workflow。OpenAPI ↔ Express 双向 inventory 已从 316/245、71 条差异收敛到 316/316、零差异，公共 Session/Mission/Run/Registry 以及 Desktop/runtime internal surface 均写入契约并标注 `x-contract-scope`。新增增量 quality gate、lint:staged 入口与可选 `.githooks/pre-commit`；Docker Worker 强制显式非 root user、网络名校验和 URL/端口校验；Studio Pause/Resume 按真实 Worker harness capability 禁用并解释原因；MissionListItem 增加 canonical `mission_projection`，旧重复字段进入迁移期；扩展并接入 legacy fallback telemetry；Task Activity 移除节点启发式进度回退。
- Files：`packages/shared-types/src/domain-lifecycle.ts`、`packages/shared-types/test/domain-lifecycle.test.mjs`、`services/control-plane/src/types.ts`、`services/control-plane/src/workflow-run-projection.ts`、`services/control-plane/src/workflow-lifecycle-audit.ts`、`services/control-plane/src/runtime/runtime-engine.ts`、`services/control-plane/src/evaluation/*`、`services/control-plane/src/node-provisioner.ts`、`services/control-plane/src/config.ts`、`services/control-plane/src/run-route-store.ts`、`services/control-plane/src/orchestration-protocol.ts`、`services/control-plane/src/legacy-compatibility-telemetry.ts`、`scripts/check-openapi-route-inventory.mjs`、`scripts/openapi-route-inventory-baseline.json`、`scripts/check-quality-gate.mjs`、`scripts/check-quality-gate.test.mjs`、`.githooks/pre-commit`、`apps/studio/src/app.js`、`apps/studio/src/task-activity-view.js`、`apps/studio/scripts/test.mjs`、`apps/studio/package.json`、`package.json`。
- Tests：OpenAPI route inventory 316/316、operationId 316/316；quality gate 定向 3/3；Control Plane TypeScript check PASS；根级 `npm run check`（含 Studio 351 项回归）保持 PASS；`git diff --check` PASS。
- Next：启动真实兼容性 observation window，提升 mobile canonical inbox 的真实设备闭环；继续推进 Docker 出网 allowlist/长时 SIGKILL、Provider 原生 pause/gate、legacy telemetry 观察期和 app.ts/app.js 纯函数拆分。真实 Provider/evaluator、生产 observation window 和 destructive compatibility removal 仍需明确授权。

### 2026-08-30 / Docker egress policy hardening / Codex main

- Status：2026-09-02 补齐 Runtime Worker 的 application-level allowlist；部署级网络 ACL 仍需独立验证。
- Completed：Runtime Worker 网络策略模块规范化 manager host/port；localhost manager 仅通过 `host.docker.internal:host-gateway` 映射；`network=none` 在需要 Manager WebSocket 时 fail-closed；配置 `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST` 时，Provisioner 将策略以 `allowlist` 模式传入 worker，worker 对 Node/SDK `fetch` 按精确 host/port 执行拒绝；生产无 allowlist 时仍要求显式 unrestricted egress 承诺。
- Files：`services/control-plane/src/runtime-worker-network-policy.ts`、`services/control-plane/src/config.ts`、`services/control-plane/src/node-provisioner.ts`、`services/runtime-worker/src/egress-policy.ts`、`services/runtime-worker/src/daemon.ts`、相关定向测试。
- Tests：网络策略 5/5、Docker Provisioner/Runtime Dispatcher 22/22、Runtime Worker egress policy 2/2、Control Plane 与 Runtime Worker TypeScript check PASS。
- Risks：Docker network 选择本身不执行端口级 ACL；任意 child-process（例如 command harness 内部的 curl）不受 Node fetch guard 约束。生产仍必须有独立、可审计的 host firewall、egress proxy 或 CNI policy；本服务不会声称 application guard 替代这些控制。
- Next：在部署层验证实际 egress policy；继续推进 canonical Agent DAG 与 Runtime Worker 的统一 conversation 执行协议，以及 Provider 原生 pause/human-gate 止损。

### 2026-08-30 / Mobile mission projection boundary / Codex main

- Status：Completed for the authorized local slice；legacy mission fields remain in observation and were not removed.
- Completed：新增 `apps/mobile/lib/mission-projection.ts` 和 `apps/studio/src/mission-projection-model.js`，集中处理 canonical `mission_projection` 读取及旧 `mission_*` / nested mission 回退；Mobile Home、Missions、Task detail、Run detail，以及 Studio 的 route/guidance/intelligence model 不再各自拼接多套 mission 表示。
- Evidence：[Mobile mission projection boundary](./evidence/mobile-mission-projection-boundary-20260830.md)、[Studio mission projection boundary](./evidence/studio-mission-projection-boundary-20260830.md)。
- Tests：Mobile TypeScript check and test suite 65/65 PASS；Studio `npm test` 357/357 PASS；Studio `npm run check` PASS。
- Risks：其他 Studio / Control Plane consumer 仍包含兼容读取；真实设备闭环与 30 天 compatibility observation window 尚未完成。
- Next：继续收敛 Studio `app.js` 内剩余 mission consumers，再推进 `DagDefinitionNode` 权威类型边界；满足 observation gate 后才评估 destructive compatibility removal。
