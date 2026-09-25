# Agent Loop / Provider / Worker 当前复核（2026-09-15）

## 结论与评分

当前实现具备可用的 Direct loop、原生 Provider 适配、Worker evidence、checkpoint 和取消语义，但 Direct 与 native harness 的执行契约仍未完全收敛。综合本领域评分 **6.4/10**：Direct loop 约 **7.6**，Worker/native 约 **5.4**，恢复和终态约 **6.2**。

与 Codex、Hermes、DeepSeek harness 的可比维度如下：

| 维度 | My Mate 当前 | Codex 类 harness | Hermes/DeepSeek 类 harness | 判断 |
|---|---|---|---|---|
| 循环控制 | Control Plane 有受控 while-loop、工具轮次、checkpoint | 原生 turn/item 事件循环，服务端掌握 turn 终态 | 通常由 runner 掌握工具调用和最大步数 | Direct 接近；native 仍依赖外部事件并缺少统一预算执行 |
| 事件/证据 | evidence V2、tool_call/result、thinking、usage | 原生事件可追踪，file change 是一等事件 | 常见结构化 tool trace 和完整结果 | 归一化做得好，但未知 native item 仍只能 requires_review |
| 终态 | completed/failed/cancelled/interrupted/incomplete 已区分 | turn status 是权威终态 | runner 明确 success/failure/timeout | Codex adapter 已保守处理，Claude SDK 仍主要依赖流结束/异常 |
| 工具预算 | Direct 按剩余预算裁剪并持久化；native 当前遇到 max_tool_rounds 直接拒绝 | harness 自身执行 turn/tool budget | runner 可在每轮拦截 | 当前最大缺口，造成合法 Worker DAG 被拒绝 |
| 恢复 | checkpoint、累计 tool rounds、resume | thread/turn 可继续或重放 | 依赖 runner checkpoint | Direct 较完整；native 的 provider state 和 fileChange replay 仍有限 |
| 副作用 | scoped workspace、artifact 收集、handoff | 沙箱和 approval policy | workspace/tool policy | 具备生产基础，但 native fileChange 需要人工核验，无法自动重放 |

## 证据

- [`services/control-plane/src/conversation-provider.ts`](../../../services/control-plane/src/conversation-provider.ts) 在约 3908、4598 行以 `while (true)` 驱动 Direct provider loop，累计 `toolRounds`，在 `conversation_tool_round_limit` 时生成可恢复 checkpoint；这条链路有明确的预算、部分输出和恢复路径。
- [`services/control-plane/src/agent-dag-runner.ts`](../../../services/control-plane/src/agent-dag-runner.ts) 在约 3886 行把节点预算、依赖上下文和 evidence contract 注入执行；约 3998 行按 provider 完成标志区分“恰好耗尽预算但已完成”和真正超限，方向正确。
- [`services/runtime-worker/src/harness/codex-appserver.ts`](../../../services/runtime-worker/src/harness/codex-appserver.ts) 的 `assertToolBudgetCanBeEnforced`：只要 envelope 存在 `max_tool_rounds` 且尚未耗尽，就抛出 `runtime_worker_tool_budget_unsupported`。这会使带有限预算的 native Worker 默认无法启动。
- 同文件等待 `turn.completed`，再由 [`services/runtime-worker/src/provider-adapters/codex.ts`](../../../services/runtime-worker/src/provider-adapters/codex.ts) 读取 `turn.status` 并转换为 completed/failed/interrupted/incomplete；这是正确的权威终态方向。
- `codex.ts` 已把 `fileChange`、未知 execution item 转成 `tool_call/tool_result` 并标注 `requires_review`，避免把副作用误认为普通文本；代价是恢复时没有通用 replay contract。
- [`services/runtime-worker/src/harness/agent-result.ts`](../../../services/runtime-worker/src/harness/agent-result.ts) 只有 completed 才产生 success handoff；失败/取消保留 accepted/running/terminal report，符合“失败不得路由成功下游”的要求。
- [`services/runtime-worker/src/harness/claude-agent-sdk.ts`](../../../services/runtime-worker/src/harness/claude-agent-sdk.ts) 同样在 native SDK 前执行不可执行预算检查，并把 SDK `maxTurns` 与 My Mate `max_tool_rounds` 分成两个概念，尚无精确映射。
- [`services/runtime-worker/src/worker-runtime.ts`](../../../services/runtime-worker/src/worker-runtime.ts) 统一 materialize workspace、收集 artifacts、提交 scoped workspace 和构造 worker events，Worker 生命周期边界清晰。

## 当前问题（按优先级）

### P0：native budget gate 过于保守

Codex 和 Claude native harness 目前不能执行调用方传来的有限 `max_tool_rounds`，而是直接拒绝。DAG runner 已经为节点分配剩余预算，因此这会把“可执行任务”变成失败任务，尤其影响并行 Worker 和重试。

建议统一成 Worker admission contract：在启动前计算 `allocated_tool_rounds`，若 harness 能在每次工具事件后计数则执行并在达到上限时中断；若不能执行，则路由到 Direct/command harness，或明确标记 capability 不兼容并在调度前阻止，而不是运行后失败。至少应覆盖 0、1、恰好达到上限、超限四种情况。

### P1：native 与 Direct 的终态和证据协议还不完全相同

Direct 能在每轮保存 provider evidence 和 checkpoint；native 只在 stream 结束后构造三段 report。进程崩溃、半截 JSONL、无 `turn.completed` 时虽然会失败，但恢复所需的 provider cursor、turn id、已完成 tool action 没有稳定 checkpoint schema。应持久化 `provider_session_id`、`turn_id`、最后确认序列、usage、tool rounds 和 replay-safe action ids。

### P1：fileChange/未知 execution 的恢复语义不足

当前标记 `requires_review` 是安全的，但没有“审阅后如何确认、拒绝、重放或补偿”的统一操作。Codex 的 file change 若已写入 workspace，重试可能重复应用。需要 side-effect receipt、内容 hash、目标 revision 和 idempotent apply/rollback API。

### P1：Claude SDK 的 maxTurns 不是 tool-round budget

`maxTurns` 限制模型回合，不等价于工具调用次数；一个回合可包含多个工具。应从 SDK 事件流计算实际 tool rounds，在每个 tool result 后做硬门禁，并把累计值写入同一 checkpoint。

### P2：provider error 与自然结束的映射需统一

Codex adapter 已把 `turn.completed.status` 作为权威来源，但 `error` 通知先写入 providerError，最终抛异常；其它 adapter（Claude/Kimi/command）需要共享 terminal outcome normalizer，避免“流正常结束但没有终态”被误当成功或仅生成模糊失败。

### P2：success handoff 仍由 report.status 驱动

`buildRuntimeWorkerEvents` 仅在 `report.status === completed` 时注入 success handoff。应额外要求 terminal outcome、completion contract 和 artifact/evidence 验收均通过，防止 Provider 错报 completed 时下游提前运行。

## 建议落地顺序

1. 先完成 Worker admission/budget capability：Direct、Codex、Claude 三者声明 `can_enforce_tool_budget` 和计数单位；调度器按能力路由。
2. 抽取共享 `TerminalOutcome` 与 `ProviderCheckpoint` schema，所有 harness 每个事件增量写入。
3. 为 fileChange 和未知 execution 增加审阅决策 API、side-effect hash 和幂等重放测试。
4. 将 completion contract、artifact 验收、evidence 完整性纳入 success handoff gate。
5. 用真实 Desktop E2E 覆盖：native budget、半截 turn、取消/重启恢复、并行 Worker 和 reviewer rework。

## 复核限制

本报告依据当前工作树源码和已有测试证据；未调用真实 Codex/Claude/DeepSeek 生产 Provider，也未把竞品内部实现当作已验证事实。竞品部分采用其公开的常见 harness 语义作能力基线，最终兼容性仍需隔离 Provider fixture 和打包 Desktop E2E 验证。
