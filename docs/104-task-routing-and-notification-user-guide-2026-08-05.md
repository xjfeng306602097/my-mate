# Task Routing and Windows Notifications

日期：2026-08-05  
范围：My Mate Studio 的 Task 入口、执行路由、唯一 Next action 和 Windows 通知

## 默认使用方式

新建 Task 时只需要描述目标并点击 `Start conversation`。系统默认使用 Auto：

- 小任务保持 Single Agent；
- 有多个独立职责时才委派 Agent；
- 需要持久运行、恢复、审批、并行或复用 Workflow 时才创建 durable DAG。

Auto 是内部策略，不是用户必须理解或选择的首屏模式。系统不会因为每次对话就创建新的 DAG。

## 明确指定执行方式

在 Task options 中可以进行低频覆盖：

- `Single agent`：只由当前主 Agent 处理，不强制创建子 Agent；
- 已发布 Workflow：直接使用指定版本，Proposal 仍会做校验；
- `Reset to automatic`：仅在存在覆盖时出现，用于恢复 Auto。

也可以在发送框中使用：

```text
/single
/auto
/workflow
/workflow <已发布 Workflow 名称或 ID>
```

未知或多匹配 Workflow 不会静默切换。已确认 Proposal 或已开始 Run 后，执行路由锁定。

`Single agent` 是执行约束，不是静默降级开关。如果当前主 Agent 缺少完成任务所需的能力，Task 会明确进入补充信息或阻塞状态，不会背着用户切回 Auto 或创建子 Agent。

除非用户明确声明，不需要选择 Provider、Model、Agent、Skill 或 Memory。Task 继承 Agent 的默认模型；新建 Agent 使用 `inherit`。显式 Model override 只在 Task options 中提供。

## Task 状态和下一步

页面顶部、Conversation、Guide 和 Outputs 使用同一个状态投影。任一时刻只显示一个主 Next action：

| 状态 | 用户看到的动作 |
| --- | --- |
| Execution plan needs review | `Review plan` |
| Confirmed Proposal ready | `Start workflow` |
| Running | `View progress` |
| Human Gate / permission | 当前卡片直接 `Approve`、`Reject` 或 `Submit` |
| Change Set pending | `Review changes` 或 `Review & save` |
| Completed + optional check | `Completed`，次级 `Check quality` |
| Quality partial/review | `Review needed` |
| Failed | `Review recovery` |

`Completed` 表示执行已结束；`Review needed` 只表示质量证据仍需人工检查，不能再把可选质量检查伪装成未完成任务。

## Windows 通知

Desktop 会轮询 Control Plane 的未读通知，并通过 Windows 原生 toast 提醒：

- Human Gate、Workspace authorization、Approval、人工输入：进入 Inbox；
- Task completed：直接进入对应 Task；
- Schedule completed/failed：进入 Scheduled。

通知 ID 按资源稳定生成，重复轮询不会重复弹出。首次升级建立完成任务水位，不会把历史 Completed Task 全部刷屏；未决 Gate 仍会提示。Gate 被处理后关联通知自动 dismiss。

如果 Task 已删除、隐藏或归档，其孤立 Human Gate 通知会自动 dismiss，避免 `Open Task` 指向不存在的 Session。

点击通知只接受 `orchestrator`、`scheduled`、`inbox` 三个白名单导航目标，其他值回落 Inbox。

## 仍需人工介入的边界

系统仍会在权限、破坏性副作用、Human Gate、能力缺口、预算越界、失败修复、交付审核时暂停。技术字段、模型评分、普通 Agent 分配和低风险路由选择不再要求人工确认。
