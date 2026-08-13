# 任务看板 v2 修订与业务流程落地计划

> 依据：多 Agent 评审纪要（`research/task-board-review-meeting-v1.md`）+ 竞品对照（`research/competitive-comparison-2026-08-06.md`）
> 本文 = 评审决议 9 项的落实方案 + 业务流程分期落地路线。日期：2026-08-06

---

## 1. 定位与边界（写入 v2 第 0 章，回答"为什么不用 Linear / Hermes"）

**任务看板是执行控制面的人侧皮肤，不是又一个任务管理工具。**

- **vs Linear**：Linear 提供人机协作协议（指派、@、评论回流），但不做认领调度、不做强制人审、不做执行治理——它自己承认自动化委派需人兜底。Linear 可作我们的外部源，是集成关系而非替代。
- **vs Hermes Kanban**：Hermes 已有 Dispatcher 认领、依赖引擎、熔断（工程成熟），但官方明确"治理门控在范围之外"，Worker 可自行 complete。它证明了这个品类的工程可行性，也留白了我们占据的区间。
- **我们的交集位**：pull 认领 + 强制人验收门 + 结构化纠偏回流 + 独立验收态 + 内容信任分级——对照组中无人占据。
- **目标用户**：日均让 Agent 跑 ≥3 个异步任务、经常跨会话续作的单人重度用户或小团队。任务密度低于此，纯对话 + 审批已够，不应强推看板。

## 2. 评审决议 9 项 → 落实方案

| # | 决议 | 落实方案 | 落入 |
|---|---|---|---|
| 1 | 权限矩阵服务端强制化 | 看板 API 引入 actor 主体：`human`（会话用户）/ `worker`（巡回 Worker，绑定 runtime-worker 身份）/ `sync`（外部源）。状态转移单点校验函数 `assertTransition(issue, to, actor)`，非 human 的 `done / canceled / 发布todo` 硬 403 并记 Activity | P1（P0 无 Agent 写操作，仅 human） |
| 2 | IssueRun + 单向投影 | 新增 `IssueRun` 实体；卡片执行态 = Run 事件投影（单向），人操作走命令接口驱动 Gate resolve | P1 |
| 3 | lease + fencing 认领 | 认领 = issue 级 lease（`fencing_token` 单调 + `heartbeat_at` + TTL 30min，复刻 `agent-dag-lease-store` 语义）；`version` 降级为 UI 编辑冲突提示；认领计数 + 指数退避 + 连挂 2 次进 blocked（对齐 Hermes 熔断默认）；回卷前 fencing 掉旧 Run | P1 |
| 4 | 内容信任分级 | 三级：human=指令级 / agent-self=参考级 / external=数据级。仅 human 评论构成需求；外部内容 `<<<UNTRUSTED>>>` 包裹；认领响应由服务端打包上下文快照（含需求快照哈希） | P1 |
| 5 | MVP 重切 P0/P1/P2 | 见第 3 章 | — |
| 6 | 补四节 | 定位（本文 §1）、指标（§6）、API 契约（§4）、部署凭证基线（§7） | 本文 |
| 7 | 数据模型补齐 | 全部实体 + `workspace_id`、`schema_version`；Issue + `claim{}`、`dedupe_key`；见 §5 | P0 |
| 8 | 第 6 章重写为对接差距分析 | 见 §8 | 本文 |
| 9 | 原型补演示 | blocked/canceled 可见、退回闭环完整一轮、双 Worker 竞态、外部待审区、stale 回卷 | 已完成（原型 v2） |

## 3. 分期落地路线（业务流程如何落地）

### P0：纯人看板（Agent 只读）· 10–14 人日

**目标**：先把"人的半边流程"立起来——想法入池、发布、手动流转、评论、时间线，零并发风险。

- 业务流程：backlog ⇄ todo ⇄ in_progress ⇄ in_review → done 全部**由人手动流转**；blocked/canceled 可见性（滞留原列/归档）从第一天就做；外部待审区留 UI 占位。
- 交付物：3 个 JSON Schema（issue/comment/activity）→ openapi 端点（§4 的 P0 子集）→ 5 个 store（带 `schema_version`）→ Studio 五列看板 + 卡片抽屉（移植原型 v2 的交互）。
- 验收标准：状态机非法流转被服务端拒绝（表驱动测试 7 状态 × 非法边）；Activity append-only；workspace 隔离测试。
- 退出条件：自己团队用 P0 管理本功能的后续开发任务 1 周（dogfood）。

### P1：Agent 闭环 · 14–21 人日（风险全在这一刀）

**目标**：接通"Agent 的半边流程"——认领、执行、自验提交、退回重做。

- 业务流程：BoardSupervisor tick（仿 `AgentDagSupervisor`，不复用 user-schedule）→ lease 认领（fencing）→ 创建 IssueRun → DAG Run 执行 → Run 事件**单向投影**卡片进度 → 自验 + 证据（测试输出/diff）→ in_review + 通知 → 人验收/退回（退回**即时重捞**，轮询兜底）→ 多轮闭环。
- 关键规格：actor 主体与服务端仲裁（决议 1）；上下文组装层（决议 4，需求快照哈希）；stale sweeper（超时 30min > DAG 最大重试窗口，回卷前 fencing 旧 Run）；退避与熔断（连挂 2 次 blocked，配额/认证错误不立即重启——对齐 Hermes respawn 守卫）。
- 验收标准：双 Worker 竞态 fencing 测试（仿 `agent-dag-lease-fencing.test.ts`）；stale × DAG 恢复竞态矩阵；权限矩阵参数化测试（9 操作 × 3 角色）；退回后评论被消费的端到端。
- 退出条件：指标基线建立（§6），一次通过率 ≥30%。

### P2：依赖与扩展 · 按 P1 指标决定启动

- 父子/依赖（规格先行：relation 类型枚举 `blocks/parent_of`、建边环检测即拒、父卡派生状态"子卡全 done 才许进 in_review"、依赖可视化）——对齐 Hermes 引擎，但**人审门保留**
- Mobile 速记 + 移动验收；外部源同步器（GitHub issue → 待审区，token 只读最小权限 + webhook 验签）
- pipeline 方向参考 kandev"步骤间 human gate"

## 4. API 契约清单（P0 子集先行）

```
POST   /api/boards/{ws}/issues                 建卡（默认入 backlog；sync 源入待审区）
GET    /api/boards/{ws}/issues?status=&q=      列表/查重搜索
GET    /api/boards/{ws}/issues/{id}            详情（含 comments/activity/runs）
POST   /api/boards/{ws}/issues/{id}/transition 状态流转（服务端仲裁 actor+合法边）
POST   /api/boards/{ws}/issues/{id}/claim      【P1】Worker 认领（返回 lease+上下文快照）
POST   /api/boards/{ws}/issues/{id}/heartbeat  【P1】续租
POST   /api/boards/{ws}/issues/{id}/comments   评论（作者信任级由服务端盖章）
GET    /api/boards/{ws}/issues/{id}/activity   时间线（per-issue sequence 增量）
POST   /api/boards/{ws}/review-inbox/{id}/{approve|reject}  外部待审
GET    /api/boards/{ws}/policy  + PUT          巡回节奏/超时/配额族
```

契约先行：`schemas/` 落 issue/comment/activity 三个 JSON Schema → openapi yaml → `generate:control-plane` 再生成（仓库硬性门禁）。

## 5. 数据模型 v2（相对 v1 的增量）

```
全部实体   + workspace_id, schema_version
Issue      + claim { worker_id, fencing_token, heartbeat_at, expires_at, attempt }
           + dedupe_key（标题归一化哈希，服务端唯一约束兜底查重）
           + trust_tier（描述来源级：human|external）
           - stale(bool)  ← 删除，stale 由 lease 过期派生
IssueRun   { id, issue_id, dag_run_id, attempt, fencing_token, status, 新实体
             snapshot_hash, created_at, ended_at }
Comment    + trust_tier（human=需求 / agent=工作记录，服务端盖章，不可自报）
Activity   + sequence（per-issue 单调）, idempotency_key, actor 凭证标识
BoardPolicy+ quota { agent_create_per_day, claim_per_tick, max_retries=2, backoff_base }
```

## 6. 验证指标与弃用阈值（新增节）

| 指标 | 目标 | 决策阈值 |
|---|---|---|
| 发布后无需人工干预一次通过率 | ≥50% | <30% 且中位退回 >3 轮 → 回炉需求打磨流程 |
| 验收退回轮次中位数 | ≤2 | >3 → Agent 自验/证据制返工 |
| backlog→todo 转化率（30 天） | ≥20% | <10% → 积压池变坟墓，加"积压周报"grooming |
| 看板任务 vs 纯对话任务占比 | 逐月上升 | 连续 2 月 <20% → 重新论证定位 |
| stale 回卷率 | ≤10% | >25% → 巡回/超时参数返工 |

## 7. 部署与凭证基线（新增节）

默认绑 `127.0.0.1` + 本地凭证；LAN/公网须先完成 actor 鉴权才可开启；v1 **不提供** `external_review=false` 开关；外部同步 token 只读最小权限、存系统钥匙串；webhook 验签；附件 MIME 白名单 + 路径沙箱。

## 8. 对接差距分析（替换 v1 第 6 章）

| 能力 | 结论 | 动作 |
|---|---|---|
| approval Gate ↔ in_review | 属实（`waiting_human` 终态存在） | 新建桥接层，人验收 → resolve Gate |
| Manager/Worker 事件流 | 是 run-scoped，issue 投影需新写 | 自建 per-issue 序号化审计（cursor+幂等模式照抄 `agent-dag-event-store`） |
| stale 回卷 | recovery 无"重新排队"语义 | 新建 BoardSweeper，复用 lease 语义与 `server.ts` 看门狗模式 |
| 定时调度 | user-schedule 承载用户任务语义 | 仿写 BoardSupervisor，不混用 |
| 通知 | 无推送通道，仅通知中心 | 改述"进通知中心"，Mobile 轮询 inbox |
| 并发互斥 | 仓库惯例 = lease+fencing | 直接复用，不用裸 version |

## 9. 原型 v2 调整清单（已实施，对照走查）

1. blocked 卡片滞留原列 + 红色阻塞角标（含原因）；canceled 进完成列归档区，卡片不再消失
2. 退回闭环完整演示：退回附评论 → **即时重捞**（不等巡回）→ Agent 认领时引用评论 → 提交审核时逐条回应
3. 双 Worker 乐观锁竞态：一赢一冲突，活动流可见
4. 外部待审区：GH 卡先人审（通过/拒绝留痕），外部描述以"不可信内容"样式包裹（信任分级）
5. stale 回卷演示：进行中卡片可"模拟 Worker 掉线" → sweeper 回卷（ fencing 旧 Run）
6. 评论信任分级标注（人=需求 / Agent=工作记录）；quickAdd 改内联表单；拖拽走合法边仲裁并提示；done 列归档折叠
