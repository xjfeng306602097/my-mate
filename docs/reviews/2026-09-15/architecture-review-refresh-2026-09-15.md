# My Mate 架构复核更新（2026-09-15）

本次复核由两个 GPT-6 Astra 独立完成，并结合当前工作树、Control Plane/Runtime Worker/Studio 检查结果和 Terra 的 DAG 修复验证。

## 结论

当前综合成熟度为 **6.9/10（约 6.6–7.2）**。My Mate 已经具备 Agent Harness 的主要形态，但默认生产可靠性仍低于 Codex、Hermes 和 DeepSeek Harness 可观察到的目标水平，因此暂不应宣称同等级。

| 领域 | 评分 | 结论 |
|---|---:|---|
| Agent loop | 7.2 | Direct loop 的持久化 turn、工具轮次、终态和 completion contract 已成形；native Worker 的 capability admission、增量 checkpoint、真实中断/恢复仍缺实证。 |
| Multiple agent | 7.4 | 子 Session、并行执行、取消、lease/fencing、深度和预算控制已具备；跨 DAG 结果版本、预算公平性和重启边界仍不足。 |
| DAG / workflow | 7.3 | Proposal→confirm→run、并行池、依赖结果、Reviewer/rework、Human Gate 和恢复能力已具备；默认 latest fallback 与 workspace claim 强制性仍是 P0 风险。 |
| Memory | 7.0 | relational canonical、事务 funnel、版本/来源/生命周期、derived export retry 和 deterministic evaluator 已具备；跨进程缓存失效、大规模召回质量和标注集仍不足。 |
| Skill / Plugin | 7.6 | manifest、digest、scope、trust 和回滚边界较完整；revoke、升级回滚、进程隔离和真实容器验收不足。 |
| UI / 生产集成 | 6.6 | Studio 408 项检查通过，已通过一条打包 Desktop 并发任务 E2E；重启恢复、真实 Provider、DAG 终态、Memory recall 和隔离性尚未闭环。 |

## 本次已确认

- Terra 修复了 Reviewer rework 后仍引用旧 result 的终态缺陷：受影响 target 的 `review_result_bindings` 会被清理，下一轮 Reviewer 重新绑定最新 result，未受影响的并行 target 继续保留原 pin。
- `agent-orchestration.test.ts` **109/109 通过**，其中包含单目标和并行 A/B Reviewer rework 回归。
- Control Plane、Runtime Worker TypeScript check 通过；Studio 检查 **408/408 通过**。
- 打包 Desktop 的并发任务 E2E 已证明后台任务完成不会抢走新建任务的草稿和焦点；Gateway/Control Plane 内部身份注入问题也已修复。

## 仍需落地的优先项

### P0

1. 在节点进入 ready/running 时强制写入 immutable dependency binding，移除默认 `legacy_fallback`；只有显式 migration mode 才允许 latest fallback。当前实现仍见于 `services/control-plane/src/agent-dag-runner.ts` 的 `dependencyResultBundle()`。
2. 将 workspace `(workspace_id, path, lease/node)` claim 下沉为原子写入门禁，未持 claim 的写入必须拒绝；diff 扫描仅保留为诊断证据。
3. 为 native Worker 增加 capability admission：声明计数单位、是否可中断和 checkpoint 能力；不可满足节点预算时在调度前转 Direct 或明确阻断。

### P1

1. 统一 Direct/native Worker 的 `TerminalOutcome`、`ProviderCheckpoint`、usage/tool-round 计数和半截 turn 恢复；修正 completion contract 评估与 AgentRun 终态写入的顺序。
2. Reviewer 写回必须校验 target result ID、attempt、branch/fork、state revision 和 digest，禁止只按 task 的 latest result 验证。
3. 将 DAG budget reservation 做成数据库级 reserve/commit/release，并支持崩溃后的过期回收和幂等。
4. 完成 typed dependency contract、deterministic summary、content hash 和可分页 evidence ref，避免汇总节点依赖自由文本或字段截断。
5. 补齐 native 增量 checkpoint、effect receipt、replay-safe action ID 和副作用补偿接口。

### P2

1. 完成打包 Desktop 的 Control Plane 重启、checkpoint recovery、DAG Reviewer/rework 终态、Memory recall、workspace/Agent isolation E2E。
2. 增加 Skill/Plugin revoke、升级回滚、镜像缺失和跨进程恢复矩阵。
3. 增加多租户公平调度、provider rate limit、queue latency、retry storm 和背压指标。

## 竞品对标边界

对比只采用公开可观察能力：Codex 在 turn/item 终态、interrupt/resume 和 provider evidence 上领先；Hermes 在统一长任务 loop 与扩展机制上领先；DeepSeek Harness 的公开内部资料有限，本评审只把事件审计、effect receipt 和 session 恢复作为目标能力，不对未公开实现作断言。
