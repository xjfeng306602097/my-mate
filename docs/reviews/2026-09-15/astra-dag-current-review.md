# Astra 复核：Multiple Agent 与 DAG 当前实现（2026-09-15）

## 结论

当前 DAG/Multiple Agent 已达到“可恢复、可审计的工作流运行时”雏形，整体 **7.1/10**。并发调度、lease/fencing、失败重试、review/rework、结果绑定和输入大小上限已经明显高于普通脚本式 Agent harness；但距离 Codex 原生 task runtime、Hermes 的长任务队列语义和 DeepSeek harness 的严格执行契约仍有生产差距。主要差距集中在契约强制程度、跨进程一致性和共享 workspace 的资源隔离。

## 证据与已具备能力

- `agent-dag-runner.ts:273-327` 从 `path_claims` 和节点 action 提取文件产物，避免把整个共享 sandbox diff 错归给当前节点；产物带 `producer_agent_run_id`、路径、hash 和 action 来源。
- `agent-dag-runner.ts:1280-1310` 为 reviewer 首次选择结果建立 `review_result_bindings`；`1330-1375` 将固定 result id、state revision、验证状态和 producer lineage 放入 reviewer evidence。
- `agent-dag-runner.ts:1519-1585` 生成带 schema/version、producer、result binding、artifact/evidence refs 的依赖结果包，并在 `32 KiB` 上限内压缩字段；`3850-3860` 持久化 reviewer 输入 digest 和 result ids。
- 调度器（约 `2600-2840`）使用 work-conserving pool、最大并发、fanout 限制、AgentRun/tool-round/runtime 三类预算和 lease；预算耗尽时只有仍有必需工作才转 `waiting_human`。
- review/rework（约 `3443-3520`）保留历史、按 reviewer verdict 重新排队并使用幂等 key；终态汇总同时检查 failed/blocked/gate/reviewer/completion contract。
- 已有 `agent-dag-restart-process.test.ts`、`agent-dag-historical-repair-e2e.test.ts` 等覆盖进程重启、部分 parallel join、terminal event repair 和历史修复。

## 发现的问题（按优先级）

### P0：依赖契约仍允许隐式 latest fallback

`dependencyResultBundle()` 在没有绑定时仍返回 `legacy_fallback: true`（约 `1545-1550`），随后 `bindDependencyResults()` 才尝试补绑定。这意味着旧 DAG 或并发恢复窗口可能把“当前最后一条结果”送给下游，破坏 Codex 式 pinned input 语义。应在 ready→running admission 时一次性写入所有依赖的 `{result_id,state_revision,producer_node_id,producer_task_id}`，缺失或失效直接阻断节点并生成可恢复事件；legacy fallback 只允许显式 migration mode。

### P0：共享 workspace 的 path claim 仍是软约束

当前 lineage 依赖 `conversation_coding_transaction.path_claims`。若两个节点共用同一 session 或旧 action 未写 claim，`workspaceFileArtifacts()` 会无法证明 producer；而命令 action 的 `changed_paths` 仍来自节点自报结果。生产模式需要在 workspace service 层以 `(workspace_id,path,lease/node)` 原子 claim，并拒绝未持有 claim 的写入；产物扫描只能作为诊断 evidence。

### P1：reviewer 绑定的有效性检查不够严格

`bindReviewerResults()` 会接受已有 result id，只检查结果是否存在，未强制检查其 producer node 仍是 reviewer 的 declared target、result 状态是否 completed/verified、state revision 是否与当前 DAG 分支兼容。应验证 target node、attempt、branch/fork lineage 和 result digest；不匹配时标记 stale review input 并重新绑定或等待人工。

### P1：预算预留与实际消耗存在超卖/欠记风险

调度池按 task `max_tool_rounds` 预留，但实际 provider 返回的 tool rounds、重试和 reviewer rework 在不同事务中回写。进程崩溃发生在“预留后、run 持久化前”时，恢复依赖重算，可能短暂超卖；并发 worker 也需要数据库级原子 reserve。建议增加 `budget_reservations`（run id、额度、expires_at），commit/release 均幂等，恢复时回收过期 reservation。

### P1：waiting_human 的原因与可执行动作仍不够类型化

预算、provider block、workspace authorization、review reject 都映射到 `waiting_human`，但 UI/API 需要依赖字符串 reason 推断下一步。应定义 `blocking_reason` union、required_action、resume_token 和 retryability，并在 DAG、node、task 三层保持一致。

### P1：子 DAG/跨 DAG 结果引用需要租约和版本边界

当前 `workflow_run_id/node_run_id` 可追溯父子关系，但依赖结果包主要按 task/result 查询。跨 DAG 引用应携带 source dag id、branch id、checkpoint revision 和 retention policy，防止父 DAG 重试后子 DAG继续消费旧结果。

### P2：汇总节点压缩会丢失可读上下文

32 KiB cap 和字段截断能避免超限，但没有统一的“摘要、证据索引、原文 URI”三层协议。超过上限时应先生成 deterministic summary，并保留 content hash 与可分页 evidence ref，避免模型只看到截断半句。

### P2：并发公平性与背压指标不足

当前 pool 是 work-conserving，但没有 tenant fairness、优先级 aging、provider rate-limit feedback 或 queue latency 指标。Hermes/Codex 类长任务需要可观测的 admission latency、active leases、retry storm 和 per-provider saturation。

## 与竞品层级对比

| 维度 | 当前 My Mate | Codex 类 runtime | Hermes | DeepSeek harness |
|---|---|---|---|---|
| Agent loop | Direct/Worker 均有持久 run、tool budget、终态事件；native capability 仍需路由约束 | 单一 task loop、终态和中断语义更统一 | 强调长任务队列与可恢复执行 | 强调 provider/tool 协议严格匹配 |
| Multiple Agent | DAG 并发、fanout、子 DAG、review/rework 已具备 | 原生并行 task 与 workspace 隔离成熟 | 队列/worker 编排成熟 | 多 agent 依赖显式 harness contract |
| DAG | frontier、条件、循环、人工 gate、lease/fencing 完整 | 通常由上层 task graph 驱动，执行契约更集中 | workflow/state machine 稳定性高 | 依赖和工具 schema 更严格 |
| 结果契约 | typed output、result id、input digest 已有，但保留 legacy fallback | 输入输出绑定默认强制 | 事件/状态驱动 | tool/result schema 失败即停 |
| 恢复 | 已覆盖重启和 terminal repair；跨进程预算 reservation、跨 DAG branch 仍不足 | checkpoint 与 task identity 更统一 | 长任务恢复经验更完整 | 依 provider 能力，通常保守失败 |

因此当前实现的 DAG 功能面可评为 **7.5/10**，可靠性 **6.5/10**，多 Agent 编排 **7.0/10**。功能广度接近竞品，但默认安全契约尚未达到其生产门槛。

## 建议落地顺序

1. **P0**：移除默认 latest fallback；实现 admission-time immutable dependency binding 和 stale binding 失败事件。
2. **P0**：把 path claim 下沉到 workspace 写入原子事务，禁止无 claim 写入，补同 workspace 并发冲突测试。
3. **P1**：增加 reviewer target/branch/attempt/digest 校验；补 reject→rework→retry 后 reviewer 不读旧结果测试。
4. **P1**：实现跨进程 budget reservation/recovery，覆盖 kill/restart、重试和 rework 超卖场景。
5. **P1**：统一 blocking reason/required action/resume token 协议并让 UI 直接渲染。
6. **P2**：定义摘要+hash+分页 evidence ref 的汇总输入协议；增加租户公平和 provider 背压指标。

## 验证限制

本次复核为只读代码审查。尝试运行 Control Plane DAG 测试时，仓库测试 runner 在受限环境触发 `spawn EPERM`，因此不能把该次命令视为通过；已有的历史测试日志和源码证据仅用于确认覆盖面。生产结论仍需使用隔离打包桌面应用完成双任务并发、DAG review/rework、进程重启和 workspace 归属 E2E。
