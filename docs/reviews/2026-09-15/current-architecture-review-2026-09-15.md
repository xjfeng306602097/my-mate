# My Mate 当前架构复核（2026-09-15）

## 结论

My Mate 已经具备真正 Agent Harness 的主要组成：持久化 Agent loop、Provider/Worker 边界、并行子 Agent、结构化 DAG、Reviewer/rework、Memory funnel、Skill/Plugin 权限边界和 Studio 事件投影。当前工作树的架构完整度高，但跨执行边界的默认可靠性还没有达到 Codex、Hermes、DeepSeek Harness 可观察到的生产门槛。

综合评分约 **6.8/10（±0.5）**。这不是功能数量评分，而是“默认路径是否可执行、终态是否可信、重启后是否能重建、证据是否足够”的工程评分。当前最严重的问题是 native Worker 的预算能力、DAG 依赖的隐式 latest fallback、共享 workspace 的写入归属、Memory 事实与生命周期事件不原子，以及完整 Desktop E2E 尚未闭环。

## 领域评分

| 领域 | 评分 | 判断 |
|---|---:|---|
| Agent loop / Provider / Worker | 6.4 | Direct loop 约 7.6；native Worker 约 5.4。终态归一化方向正确，但有限 tool budget 目前会被 native Codex/Claude 直接拒绝。 |
| Multiple Agent | 7.0 | 子 Session、并行池、取消、lease/fencing 和结果回传已成形；预算预留和跨 DAG 版本边界仍不足。 |
| DAG / Workflow | 7.1 | DAG 功能约 7.5、可靠性约 6.5。review/rework、typed result、pin、输入上限是优势；默认 legacy fallback 和 path claim 强制性仍是生产风险。 |
| Memory | 6.5 | canonical relational retrieval、scope、TTL、cache fingerprint 已改善；mutation 与 lifecycle event 尚未同一事务，缺少质量门禁。 |
| Skill / Plugin | 7.5 | manifest、digest、scope、trust、回滚边界较清晰；缺真实容器、撤销、升级和跨进程验收。 |
| 恢复 / 事件一致性 | 6.0 | SSE/sequence、checkpoint、lease recovery 较好；native 增量证据和 Memory ledger 仍可能断裂。 |
| UI / 生产集成 | 6.5 | async ownership 源码和专项 7/7 通过；打包应用的并发、重启、DAG、Memory recall E2E 尚未完成。 |

加权结果约为 **6.8/10**。与竞品的比较只使用公开可观察机制：Codex 的 turn/item/interrupt 终态，Hermes 的统一长任务与可插拔运行时，DeepSeek Harness 的事件化 session/effect 记录；不对三者内部成功率或未公开实现作推断。

## 已确认的强项

- Direct loop 已有工具轮次、checkpoint、部分输出和可恢复的 completion contract。
- Worker 已把 Codex `fileChange` 和未知 execution item 归一化为 `tool_call/tool_result`，并对不确定副作用打 `requires_review`。
- DAG 已具备并发池、fanout 限制、lease/fencing、review/rework、结果 ID 和 reviewer input digest；依赖 bundle 有 32 KiB 上限。
- Memory 检索已优先读取 relational primary；cache 同时校验 canonical fingerprint、generation、TTL 和 embedding fingerprint，并使用 `structuredClone` 隔离调用方修改。
- Skill/Plugin 已有 manifest/digest、权限 scope、信任边界和注册失败回滚。
- Studio async ownership 已覆盖 session、request 和 selection generation；Studio 全量 408 项检查通过。

## 必须优先处理的问题

### P0-1：native Worker 预算门禁会拒绝合法任务

`services/runtime-worker/src/harness/codex-appserver.ts` 和 `claude-agent-sdk.ts` 在收到 `max_tool_rounds` 时，只要预算尚未耗尽就抛出 `runtime_worker_tool_budget_unsupported`。DAG runner 已经分配了节点预算，因此合法的 Worker DAG 可能在真正执行前失败。

落地要求：增加 Worker admission capability（能否硬性计数、计数单位、可否中断），能执行的 harness 在每个 tool result 后强制计数；不能执行的 harness 在调度前路由到 Direct 或明确阻断。不得让所有带有限预算的 native 任务默认运行后失败。

### P0-2：依赖结果仍允许隐式 latest fallback

`dependencyResultBundle()` 在缺少 binding 时仍可能返回 `legacy_fallback: true`。并发恢复窗口会让下游看到新的 latest result，而不是 admission 时固定的 `{result_id, state_revision, producer_node_id, producer_task_id}`。

落地要求：节点进入 ready/running 前一次性写入 immutable dependency binding；binding 缺失、过期或分支不匹配时阻断并生成可恢复事件。legacy fallback 仅允许显式 migration mode。

### P0-3：共享 workspace 的 path claim 仍是软约束

当前产物归属优先读取 path claim 和节点命令 action，但命令的 `changed_paths` 仍主要来自 action 结果自报。共享 session 或缺 claim 时，系统无法证明究竟哪个节点产生了文件。

落地要求：workspace service 对 `(workspace_id, path, lease/node)` 做原子 claim，未持有 claim 的写入直接拒绝；扫描 diff 只作诊断证据。显式依赖复用必须保留原 producer/result/version。

## P1 问题

1. Reviewer 需要强制校验 target node、attempt、branch/fork、state revision 和 result digest；写回只能命中明确 result ID。
2. DAG 预算需要数据库级 reservation、过期回收和幂等 commit/release，避免进程崩溃后的并发超卖。
3. `waiting_human` 应使用类型化 `blocking_reason`、`required_action`、`resume_token` 和 `retryable`，由 API/UI 直接渲染。
4. native Worker 需要增量 checkpoint：provider session、turn/cursor、usage、tool rounds、effect receipt 和 replay-safe action ID。
5. fileChange/未知 execution 需要 side-effect hash、目标 revision、确认/拒绝/重放/补偿 API，避免重试重复应用副作用。
6. Memory 的 fact/version/source/lifecycle event 要在同一 SQLite transaction 提交；JSON mirror/journal 只作为可重试 derived export，并进入可查询 retry queue。
7. Memory 需要 deterministic evaluator 和标注集，至少测 precision@k、recall@k、错误事实注入率以及 p50/p95 延迟。
8. 跨 DAG 结果要绑定 source DAG、branch、checkpoint revision 和 retention policy。

## P2 问题

- 汇总输入超限时应采用 deterministic summary + content hash + 可分页 evidence ref，不能只做字段截断。
- 为多租户公平、优先级 aging、provider rate limit、queue latency、retry storm 增加指标和背压策略。
- Skill/Plugin 需要 deterministic fake executor 的 revoke、升级回滚、进程重启、镜像缺失矩阵，再补受控容器验收。
- Direct、native Worker、DAG 和 Memory 仍各自维护部分相似合同，应逐步抽取共享的 `TerminalOutcome`、`ProviderCheckpoint`、`BudgetAdmission`、`EffectReceipt` 和 `ContextSnapshot` schema。

## 验证状态

已通过：

- `npm --prefix services/runtime-worker run check`
- `npm --prefix services/control-plane run check`
- `npm --prefix apps/studio run check`：408 pass
- Runtime Worker 既有专项测试：50 pass、1 个 opt-in live skip
- Memory canonical/retrieval 回归：2 + 15 pass
- Request security：5 pass
- Studio async ownership：7/7 pass

尚未通过或尚未完成：

- 真实 native Codex/Claude Provider 的预算执行和半截 turn 恢复。
- 完整隔离打包 Desktop E2E：A/B 并行任务、spinner、DAG reviewer/rework、Control Plane 重启、Memory recall、workspace/Agent isolation。
- 真实容器中的 Skill/Plugin revoke、升级回滚和跨进程恢复。

Studio 全量检查在受限沙箱内会因 Node `spawn EPERM` 失败；提升权限后已获得 408 项通过。该限制是测试环境限制，不应误报为产品回归。

## 推荐落地顺序

1. Worker admission/budget capability，恢复合法 native Worker 执行。
2. 移除默认 latest fallback，强制 admission-time dependency pin。
3. 将 path claim 下沉为 workspace 写入原子事务。
4. Reviewer target/branch/digest 校验与数据库级 DAG budget reservation。
5. Memory 单事务和 deterministic evaluator 门禁。
6. 重建隔离 Desktop，执行并记录完整生产 E2E，再根据结果调整评分。
7. Skill/Plugin 生命周期与容器矩阵验收。

这份复核说明当前架构已经值得继续投资，但在完成上述 P0/P1 和 Desktop E2E 前，不应宣称与 Codex、Hermes、DeepSeek Harness 达到同等生产可靠性。
