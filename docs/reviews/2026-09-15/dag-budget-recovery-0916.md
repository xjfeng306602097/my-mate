# DAG 预算与恢复边界复核

日期：2026-09-16。范围：关系型 primary 下 DAG node 的预算 reservation、AgentRun 创建、DAG `budget_usage` 投影、dispatch 标记及 TTL 回收。本记录只说明当前实现和定向 SQLite 证据，不将其作为生产多进程验收结论。

## 已收敛的边界

1. 依赖结果 reader 必须匹配 consumer 的持久 `dependency_result_bindings`。读取同一上游的后续 R2，即便提供正确字段 digest，也会在完整 binding identity 校验处拒绝；已 pin 的 R1 仍可分页读取。
2. 预算准入读取 durable `state_json.budget_usage`，并把尚未投影的 reservation 计入 active capacity。若 durable AgentRun 和其预算投影均存在，reconciliation 将 reservation 标为 dispatched，使该 run 在准入公式中只算一次。
3. 若 AgentRun 已持久化、但 `budget_usage` 尚未覆盖该 run，reservation 继续计入 active capacity。TTL 也不得释放这种记录：本地 AgentRun 不能证明 Provider 未执行，重试会造成未知重复执行风险。

## dispatch 字段的语义限制

`dispatched_at` 同时承担三件事：从 reservation admission 计数转出、阻止 TTL 回收、供 fenced recovery 判断可能已跨 Provider 边界。它不能单独表达“已写本地 AgentRun”与“Provider 已接收请求”的区别。

当前最小处理没有把 AgentRun 当作 Provider 执行证据：预算投影未落盘时保持 `reserved` 且 fail-closed。代价是 replacement owner 会被阻塞，直到现有恢复路径取得可验证的 checkpoint/turn receipt 或操作员处置；这比 TTL 后静默释放并重复 dispatch 更安全。

## 定向验证

`services/control-plane/test/agent-dag-budget-store.test.ts`：

- durable run + durable `budget_usage=1`、max runs=2：第二节点准入，旧 reservation 被 reconciliation 标为 dispatched。
- durable run + `budget_usage=0`、max runs=1：第二节点被拒，reservation 保持 undispatched。
- 同一未投影状态超过 TTL：TTL 回收返回 0，replacement owner 仍不能占用该 capacity。
- 未派发且无 durable AgentRun 的过期 reservation 仍可由新 owner 接管，已派发记录仍由 fenced recovery 按 durable run/receipt 结算。

执行证据：通过 TypeScript loader 的 SQLite 定向测试 10/10；`npm run check` 通过；完整 `agent-orchestration.test.ts` 112/112 通过。

## 未完成的真实验证

- 两个独立 Control Plane 进程的真正 kill 点：AgentRun 写入后、budget projection 前；需要确认 replacement process 显示可行动的恢复状态而非永久无提示阻塞。
- Provider request/response checkpoint 与 reservation 的显式关联。应由持久 execution receipt 区分“仅创建本地 run”与“已到 Provider 边界”，再决定继续、结算或等待。
- relation-primary 双 Runner 屏障：两个 Agent 节点同时 started、第三节点被限流、重启后不重复调用 Provider。

这些缺口保留在生产 E2E 工作包中；当前不能据此声明多进程恢复已闭合。
