# My Mate 任务看板（Task Board）功能设计 v1

> 设计来源：对 dashi-taskboard 演讲视频的深度研读（见 `research/dashi-taskboard-video-analysis.md`），
> 结合 my-mate 现有架构（对话优先任务规划 + DAG 控制面 + 审批/人工介入 + Studio/Mobile 检视面）。
> 状态：**待评审** —— 本文档与配套原型用于决策"要不要做、怎么做"，非实施稿。
> 日期：2026-08-06

---

## 0. 设计目标与定位

一句话：**给 my-mate 加一层"面向人的任务生命周期表面"，把对话降级为执行记录，把任务卡升级为跨会话的持久化资产。**

my-mate 已有"骨架"（DAG 控制面、审批、恢复、定时任务），缺的是：

1. 人有一个**池子**存放不成熟的想法，而不是被迫"一开聊就执行"；
2. Agent 有一个**交接面**定时领任务，而不是人逐个对话布置；
3. 任务有一个**生命周期视图**，状态、进度、验收一目了然，而不是埋在对话列表里。

非目标（v1 不做）：多人协作权限体系、公网部署、pipeline 节点编辑器（作为 v2 方向与 DAG 模板融合）。

---

## 1. 角色与核心概念

| 角色 | 职责 |
|---|---|
| **人（Owner）** | 记录想法、发布需求、验收、评论纠偏。是唯一能把任务置为 Done 的角色 |
| **Agent Worker** | 定时巡回待办列，乐观锁认领任务，执行并回写进度，自验后提交审核 |
| **看板服务（Task Board Service）** | 任务存储与状态机仲裁，挂在控制面之上；每次执行落到一条 DAG Run |
| **外部源（v1 可选）** | GitHub issue / 共享收集等自动入池通道，必须过人审卡口 |

核心概念：

- **积压池（Backlog）**：想法的"成熟机制"。不成熟的想法零成本存放，不触发任何执行。
- **待办列（Todo）= 人机交接面**：任务进入待办 = 正式向 Agent 发布。
- **任务卡（Issue Card）**：跨会话资产，聚合简介、验收标准、多轮会话记录、评论、附件、时间线。
- **评论即需求**：评论是任务需求的一部分，Agent 执行前必读。

---

## 2. 状态机

### 2.1 状态定义

| 状态 | 含义 | 可进入的角色 |
|---|---|---|
| `backlog` 积压 | 想法存放，不执行 | 人 / 外部源（待审） |
| `todo` 待办 | 已发布，等待 Agent 认领 | 人 |
| `in_progress` 进行中 | Agent 已认领执行中 | Agent（乐观锁认领） |
| `in_review` 审核中 | Agent 自验完成，等待人验收 | Agent |
| `done` 完成 | 人已验收 | **仅人** |
| `blocked` 阻塞 | 无法继续（附原因） | Agent / 人 |
| `canceled` 已取消 | 不再进行 | 人 |

### 2.2 流转规则

```
backlog ──发布──▶ todo ──认领(乐观锁)──▶ in_progress ──自验通过──▶ in_review ──人验收──▶ done
   ▲                ▲                         │                       │
   │                │                         │                       │ 验收不通过
   └──────想法撤回──┴──────退回(需附评论)──────┴───────退回(需附评论)───┘
                                  │
                                  ▼
        任意状态 ──▶ blocked（附原因）──解除──▶ todo
        任意状态 ──▶ canceled（仅人）
```

### 2.3 操作权限矩阵

| 操作 | 人 | Agent | 外部源 |
|---|---|---|---|
| 创建任务（入 backlog） | ✅ | ✅（查重后） | ✅（进入待审区） |
| backlog → todo（发布） | ✅ | ❌ | ❌（必须人审） |
| todo → in_progress（认领） | ✅ | ✅ 乐观锁 | ❌ |
| in_progress → in_review | ✅ | ✅（须附自验总结） | ❌ |
| in_review → done | ✅ | **❌ 硬性禁止** | ❌ |
| 退回（review→todo / 任意→backlog） | ✅（须附评论） | ❌ | ❌ |
| 置 blocked / 解除 | ✅ | ✅（附原因） | ❌ |
| 取消 | ✅ | ❌ | ❌ |
| 评论 | ✅ | ✅ | ❌ |

权限矩阵是防"黑盒"的核心：**Agent 永远不能自己闭环，外部输入永远不能直达执行。**

---

## 3. 业务流程

### 3.1 主干流程：任务生命周期

```
人                    看板服务                 Agent Worker              控制面
 │  ①记录想法            │                        │                       │
 ├────────────────────▶│ backlog                │                       │
 │  ②想法成熟,发布        │                        │                       │
 ├────────────────────▶│ todo                   │                       │
 │                      │  ③定时巡回(如每10分钟)     │                       │
 │                      │◀───────────────────────┤                       │
 │                      │  ④乐观锁认领             │ ⑤创建/复用会话          │
 │                      ├───────────────────────▶├──────────────────────▶│ DAG Run
 │                      │  ⑥进度回写(时间线/评论)    │                       │
 │                      │◀───────────────────────┤                       │
 │  ⑦通知:待验收         │  in_review             │                       │
 │◀────────────────────┤                        │                       │
 │  ⑧a 验收通过          │ done                   │                       │
 ├────────────────────▶│                        │                       │
 │  ⑧b 验收不通过:评论+退回│ todo                   │                       │
 ├────────────────────▶│ ─ ─ ─ 回到③,Agent重抓,必读评论 ▶                │
```

关键规则：

- **③巡回节奏**可配（默认 10 分钟），与 my-mate 现有定时任务能力对齐；
- **④乐观锁**：认领携带读取时的 `version`，冲突即放弃该任务——多会话/多 Worker 并发不会重复执行；
- **⑥归因**：每次状态变更/评论记录来源会话 `thread_id`，卡片可跳回产生它的对话；
- **⑧b 退回必须附评论**，评论成为 Agent 下一轮执行的新输入，形成"评论-拖回-重做"闭环。

### 3.2 流程二：想法成熟（Backlog 机制）

1. 零成本收集：人随手记、移动端速记、（可选）自动化静默喂入；
2. 人定期"耕耘"积压池：补充方案、拆分子任务、设优先级；
3. 成熟 → 发布到 todo。**没想清楚的任务永远不会进入执行**——这是与"对话框即执行"产品的根本差异。

### 3.3 流程三：外部任务入池 + 安全卡口（v1 可选）

```
GitHub issue / 共享收集 ──同步──▶ 待审区 ──人审通过──▶ todo
                                       └──拒绝──▶ canceled(留痕)
```

动机（来自演讲警告）：外部可写的入口若直达执行，等于把 prompt 注入面开放给任何人。**所有外部来源任务必须经人审一次。**

### 3.4 流程四：并发与中断恢复

- 多 Worker 并发：乐观锁认领，冲突跳过；
- 中断恢复：Worker 掉线/额度耗尽 → 任务保持 in_progress 并标记 `stale`，超时（如 30 分钟无心跳）自动回 todo 等待重捞——对齐"额度用完任务不丢，恢复后继续"；
- 人的节奏优先：巡回不打断人正在进行的会话。

---

## 4. 数据模型（v1）

```
Project        { id, key, name, workspace_path, created_at }
Issue          { id, key(MM-101), project_id, title, description,
                 status, priority(urgent/high/medium/low), labels[],
                 assignee(human|agent|null), version,           -- 乐观锁
                 parent_id, relations[{type, target_id}],      -- 父子/依赖(一等公民)
                 branch_or_worktree, source(manual|github|...),
                 review_required(bool, 外部源默认true),
                 stale(bool), created_by, created_at, updated_at }
Comment        { id, issue_id, author(human|agent), body, thread_id, created_at }
Attachment     { id, issue_id, name, mime, path, created_at }
Activity       { id, issue_id, kind(status|comment|claim|verify|...),
                 payload, thread_id, actor, created_at }        -- 时间线
ThreadLink     { issue_id, thread_id, role(plan|execute|fix), created_at }
BoardPolicy    { project_id, poll_interval_min, stale_timeout_min,
                 auto_pick(bool), external_review(bool) }
```

要点：

- `version` 乐观锁是并发认领的基石；
- `parent_id + relations`：**父子/依赖是一等公民**——视频评论区对看板类产品的主要质疑就是"复杂任务理不清父子关系会阻塞"，我们不能只做平铺卡片；
- `Activity` 时间线即审计流，也是卡片详情页的主内容；
- 存储：v1 复用控制面存储边界，Issue 作为新的一等实体，执行落到既有 DAG Run。

---

## 5. Agent 工作合约（写进 Skill / 系统提示的硬性规则）

1. **先查重再建卡**：创建前搜索现有任务，同需求追加描述，不重复建卡；琐碎事不建卡。
2. **认领必带乐观锁**：冲突即跳过，绝不强制执行已被认领的任务。
3. **执行前必读最新描述 + 全部评论**，评论与描述同等效力。
4. **进度回写**：关键节点在卡片时间线留痕（开始、里程碑、阻塞、完成自验）。
5. **自验后只能到 in_review**，并附总结评论（改了什么、怎么验证的、剩余风险）。**永不许自己置 done。**
6. 做不下去 → blocked + 原因；v1 中 Agent 无权取消任务。
7. 所有变更归因当前会话 thread_id。

---

## 6. 与 my-mate 现有架构的对接

| my-mate 现有能力 | 任务看板对接点 |
|---|---|
| DAG 控制面（审批、重试、恢复） | 任务执行 = 一条 DAG Run；`in_review` 对应 approval 挂起节点；`stale` 回卷复用 recovery |
| Manager/Worker 协议（有序幂等事件） | 看板状态变更走同一事件流，`Activity` 即事件投影 |
| 定时任务 | Agent 巡回捞取（todo worker）直接复用调度器 |
| Studio（PC） | 看板主界面：列视图 + 卡片详情 + 流程配置 |
| Mobile | 速记入 backlog、验收/评论（人在路上也能闭环 ⑧） |
| 通知 | in_review / blocked / 外部待审 触发推送 |

---

## 7. MVP 范围建议

**做**：五列看板（含 backlog）、卡片详情（简介/验收/评论/时间线/关联会话）、乐观锁认领、Agent 巡回 worker、评论-退回闭环、父子任务、stale 回卷。

**缓**：外部源同步与安全卡口（先做手动入池）、pipeline 节点编辑器、多人/LAN 协作、云端部署。

**风险与对策**：

- 复杂依赖阻塞（评论区的主要质疑）→ 父子/依赖一等公民 + blocked 冒泡到父卡；
- Agent 乱认领 → 乐观锁 + 优先级排序 + 每项目并发上限；
- 看板变"另一个要人维护的工具" → 巡回/回写全自动，人只做三件事：放想法、发布、验收。

---

## 8. 配套原型

交互原型见 `prototypes/task-board/`（看板拖拽、卡片详情、评论退回、Agent 巡回模拟、流程图与数据模型页），
用于走查第 2、3 章的全部流程。
