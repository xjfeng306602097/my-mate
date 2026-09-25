# 四城调研会话中断复盘

会话：`sess_20260925T170753552Z_000_2s2nog`。
DAG：`agent_dag_8772c375-10be-4664-b0ba-256bf3f58845`。

## 结论与时间线

DAG 确实启动并执行了。主会话的失败不等于后台 DAG 被取消。本次是两处完成判定缺陷和一个真实授权门同时出现。

以下时间为北京时间 2026-09-26（API 时间为前一日 UTC）：

| 时间 | 持久化证据 | 判断 |
| --- | --- | --- |
| 01:09:19 | 第一次 `delegate_batch` 返回 `agent_role_binding_mismatch` | 汇总任务要求 orchestrator，但选择的 `r16-architect-sol` 绑定角色为 specialist；拒绝发生在派发之前 |
| 01:09:27–28 | 修正角色后的批量派工成功，广州、深圳、北京子会话启动 | DAG 已真实运行；并发上限是 3，第四个城市随后进入执行 |
| 01:09:32 | 主回复被标记为一个 unresolved tool action failure | 恢复匹配只认幂等键；模型将 v1 改为 v2，旧的校验失败没有被识别为已修正，触发额外续跑 |
| 01:09:48 | `conversation_invalid_approval_claim` / `unrecoverable_error` | 原文“不是排队等待批准”被正则当作“等待批准”，错误终止了主回复 |
| 01:11–14 | 四个城市陆续完成；汇总进入 `workspace_authorization` Gate | 子 Agent 没有随主回复失败而取消；工作区只有 `snapshot-read`，汇总要求写入 `四城Java开发年薪调研报告.md`，故正常暂停等待授权 |

“完成”在这里指城市节点已返回并通过现有执行验收，不代表每个城市都获得完整薪资证据；例如北京结果明确记录了数据缺口。

## 实现修复

1. 审批声明检查逐个匹配局部否定，支持本次中文句式与英语否定；同一条回复后半段的真正无依据审批声明仍会被拒绝。
2. 对 `agent_role_binding_mismatch` 这种派发前失败，允许通过新的幂等键修正角色。恢复匹配核对整体目标、命名任务及数量、Agent、工具/权限等结构和汇总契约；允许重述子任务说明，不把它当作任务身份。任务缺失、汇总目标不同和实际执行失败仍保留为未解决。旧 Action 不删除、不伪装成成功。
3. 主回复中断时，如本会话 DAG 仍在运行，明确显示子 Agent 继续独立执行。
4. 当前 DAG 的真实待决 Gate 优先于旧主回复失败及下游 queued 状态，给出 `review-task-gate` 入口。

没有降低 Workspace 权限要求，没有重写生产会话的历史检查点，没有重新派发四个城市的调研。

## 验证与边界

- 审批误判、角色修正和 UI 状态均先以失败测试复现，再修复。
- HTTP / stream 审批否定与真实声明、角色恢复及 Provider 回归：64 项通过。
- Agent loop 与 DAG Workspace 授权等相关回归：59 项通过（与上项有部分重复）。
- Studio 全量：553 项通过。
- 实际会话的派工参数和回执，在独立测试存储回放通过：handoff 为 satisfied，当前 UI 引导为 review-task-gate。没有访问付费 Provider 或修改真实任务。
- 类型检查、质量门与最终代码检查另见 `output/session-2s2nog-review/`。

本轮没有声称完成新的 Electron 端到端验收，也没有强制重启正在使用的 Desktop。后端修复需要重启加载；界面模块需要重新加载。

## 这个会话如何继续

四个城市的结果已保存，只需继续汇总节点。当前门：`agent_gate_dda9db5a-9779-42c4-b311-24bd5eabce0c`。

在 Desktop 的 Steps 中打开“四城 Java 年薪汇总报告”，通过原有 Continue / Workspace 授权流程允许沙箱写入。运行时会使用已保存的四份上游结果继续汇总；最终应用到真实工作目录仍走原有 Change Set 审阅流程。

不能通过把 Gate 改成已批准、篡改 checkpoint 或扩大权限来假装任务已修好。
