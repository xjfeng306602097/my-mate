# Astra 独立复核：Agent loop 与 Worker 原生协议

复核时间：2026-09-15 17:38（Asia/Shanghai）。对象为当前 dirty 工作树，HEAD `363a6c6c594deb71c8d04a3ef3e9a838d76560fa`；只做评审及隔离 fixture，没有修改产品源码、配置、Provider，没有调用外部模型。

**本领域独立评分为 6.5/10，约 ±0.5。R1、R2、R7 均有生产源码支持，主要问题是 Worker 原生协议与控制面合同之间的信息损失。Direct loop 的既有修复真实存在，不能据此说所有会话都会假成功、没有预算或无法恢复。** 此分数只评价 loop/Worker，不重新计算整个产品的加权总分，也不是任务成功率。

| 范围 | 分数 | 依据与限制 |
|---|---:|---|
| Direct loop | 7.5 | 流式和非流式均有完成合同、预算核算、工具准入和压缩摘要恢复实现；已有定向证据，本次没有重新跑完整 Direct 套件 |
| Worker 原生协议 | 5.5 | 有真实 SDK/app-server 接入、文本/工具/usage 归一化，但原生终态、副作用和调用者预算仍有关键漏接 |
| 共享控制外壳与恢复 | 7.0 | lease/fencing、取消、持久 job/checkpoint、未知工具恢复 gate 已存在；正确性依赖 adapter 提供完整事实 |

原报告 Agent loop / Provider 的 7.0 位于本复核的不确定度上沿，属于可解释的工程判断，没有足够依据称之为伪造评分。建议保留分项差异，避免读者误解为 Native 与 Direct 已达到同一成熟度。

## 基线和路由范围

已在读取前后核对 [源码指纹](C:/project/my-mate/docs/reviews/2026-09-15/current-review-source-snapshot.json)：`conversation-provider.ts`、`runtime-worker-conversation-turn.ts`、`provider-adapters/codex.ts`、`harness/codex-appserver.ts`、`harness/claude-agent-sdk.ts` 五个文件 SHA256 全部与 17:27 的报告 snapshot 一致。故以下 R1/R2/R7 是本次观察时仍存在的基线缺陷；没有把 Terra 的待验修复算作已落地。后续文件变化需要重新核对，不能沿用本签核称修复通过。snapshot 未包含 `agent-result.ts`，该文件已读取当前源码，但不声称它与更早版本一致。

[app.ts:10095](C:/project/my-mate/services/control-plane/src/app.ts:10095) 按 Session 的 `execution_boundary` 选择 Worker 或 Direct；[DAG 入口:10785](C:/project/my-mate/services/control-plane/src/app.ts:10785) 只有显式 Worker 边界才接对应 dispatcher。因此 R1/R2 限定 Codex native Worker，R7 限定相应 native Worker Harness，不能外推为默认 Direct 路径的普遍缺陷。

`streamSessionConversationTurn` 的 guarded input 已在 [app.ts:10063](C:/project/my-mate/services/control-plane/src/app.ts:10063) 到路由点为两个入口共用 lease 与回调 fencing，finally 统一释放租约；Worker dispatcher 也有 [取消传递:634](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:634) 和 [abort 监听:750](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:750)。这是实质统一。外壳统一不能自动证明内部 terminal、effect、budget 行为等价。

## R1：失败/中断终态可被转换为成功（P1，确认）

生产链为 [Codex Harness:85](C:/project/my-mate/services/runtime-worker/src/harness/codex-appserver.ts:85) 仅按 `turn/completed` 方法名结束；[adapter:159](C:/project/my-mate/services/runtime-worker/src/provider-adapters/codex.ts:159) 把 `turn.status` 保存到普通 `model_turn` payload，没有生成错误；[Harness:89](C:/project/my-mate/services/runtime-worker/src/harness/codex-appserver.ts:89) 只检查累计 error event 和非空文本；[result builder:74](C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:74) 固定生成 completed，并在 [第 89 行](C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:89) 输出 success handoff。

准确触发条件是：Worker 使用 Codex app-server，终态 failed 或 interrupted，此前有文本，**没有另外收到已识别的 error event，且本地 AbortSignal 尚未 aborted**。如果收到独立 error event，或本地 signal 已取消，当前 Harness 会抛错；不能写成“一切失败/取消都误判成功”。

影响可继续传播：[worker-runtime.ts:82](C:/project/my-mate/services/runtime-worker/src/worker-runtime.ts:82) 根据报告生成成功 handoff/终态事件；[控制面:705](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:705) 接收 completed report，只要求已有输出；[第 725 行](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:725) 写 satisfied，随后完成 checkpoint。原生 failed payload 没有被该 completed 分支再次核验。此链是静态追踪，不是本轮真实 Hub/DAG/UI 的动态端到端运行。

证据可信度：**高（生产源码 + 当前 adapter 独立复现 + 既有 Harness fixture）**。本次进程内检查 failed/interrupted 均得到 `errorEvidence=0` 和保留的 partial output。原报告日志的 failed→completed 来自实际生产 Harness 搭配本地假 app-server；它没有证明真实外部 Codex 在某版本必定发出完全同序列，也没有测真实取消链路。最低修复目标是明确 terminal outcome，在生成成功报告前校验；partial output 应可保留供恢复查看。

## R2：原生 fileChange 未进入恢复所依赖的执行记录（P1，确认）

[Codex adapter:96](C:/project/my-mate/services/runtime-worker/src/provider-adapters/codex.ts:96) 的 started 白名单只接 command/MCP/tool/function；[第 141 行](C:/project/my-mate/services/runtime-worker/src/provider-adapters/codex.ts:141) 的 completed 分支同样没有 fileChange。未知 item 返回空数组。

触发为 native Worker 收到 `fileChange` 的 started/completed，包括本地 fixture 使用的 `changes`/path/diff。两条消息在本次检查中总共生成 0 个规范化事件。恢复只在 [durableToolRecovery:138](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:138) 读取 tool_call/tool_result；[第 281 行](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:281) 的未完成副作用 gate 和 [第 308 行](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:308) 的已完成非只读工具 gate 都依赖这些数据。因此这类原生变更既不产生 unresolved id，也不产生 completedUnsafeTools。

证据可信度：**高（adapter 独立复现 + 恢复调用链静态核查）**。已证明的是执行证据缺口和 gate 输入缺失；未实测磁盘文件真的被重复修改。Worker 另外还有 scoped workspace、artifact collection/commit（[worker-runtime.ts:187](C:/project/my-mate/services/runtime-worker/src/worker-runtime.ts:187)），所以不能把结论扩大为“所有文件输出都丢失/磁盘修改一定已经对外生效”。原报告对此已相当克制。

最低修复目标是把 fileChange 的身份、涉及路径、状态与结果变成恢复可读的记录，未知执行 item 保留待核验状态。验收应覆盖实际写文件后中断/重启，而不只验证 parser 产生两个事件。

## R7：调用者工具预算没有落到 native Harness（P2，确认）

[Worker envelope:250](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:250) 携带 accumulated_tool_rounds 和 max_tool_rounds；[Claude SDK:101](C:/project/my-mate/services/runtime-worker/src/harness/claude-agent-sdk.ts:101) 仍直接调用 query，[第 111 行](C:/project/my-mate/services/runtime-worker/src/harness/claude-agent-sdk.ts:111) 的 maxTurns 仅取环境值（默认 8）。Codex Harness 的 request/notification loop 没有消费这两个字段，Worker 执行外壳 [worker-runtime.ts:187](C:/project/my-mate/services/runtime-worker/src/worker-runtime.ts:187) 也没有它们的准入检查。

本次独立注入本地 query，在 `max_tool_rounds=1, accumulated_tool_rounds=1` 时观察 `queryInvoked=true, sdkMaxTurns=8, report=completed`。没有发网络请求，没有证明真的执行了 8 次工具。maxTurns、工具调用数、工具轮数不是同一计量，不能以把 maxTurns 改为 1 作为完整修复。

Direct 应区别对待：[app.ts:8941](C:/project/my-mate/services/control-plane/src/app.ts:8941) 会在执行前计算剩余工具预算，耗尽则拒绝；Worker 在 [app.ts:10101](C:/project/my-mate/services/control-plane/src/app.ts:10101) 进入独立 dispatcher，不经过该 Direct 准入。Worker 有 timeout 和 dispatch retry 限额，但它们不能替代工具预算。

证据可信度：**高（当前生产 SDK Harness 注入复现 + Codex/Worker 静态搜索）**。问题是 native attempt 没有遵守调用者合同，影响限定为走这些 Worker Harness 的任务。是否造成真实任务超支、超多少，本轮未知。

## Direct 修复与原报告措辞复核

- 当前流式/非流式分别在 [conversation-provider.ts:4233](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4233)、[第 4888 行](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4888) 先计算完成合同再设置 AgentRun 状态并持久化。旧报告“先 durable completed 再判合同”的缺陷不能直接沿用。
- [第 4090 行](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4090) 和 [第 4750 行](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4750) 有 round accounting，超出 remainingTotalTokens 会设置 budgetLimitReason，再进入完成合同。旧的最终回复 token 漏判已有实质修复。
- [contextSummaryPrompt:807](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:807) 明确读取压缩 loop snapshot summary。不能再仅凭旧报告说压缩摘要不会恢复；本轮没有重做压缩后进程崩溃测试，不能进一步保证所有历史上下文逐字恢复。
- 主报告 R1 的“原生 Worker”建议写为“Codex app-server Worker 在缺少独立错误通知的终态路径”，R2 保持“副作用证据缺口”，R7 保持“预算字段未消费”。三项实质结论没有夸大到真实模型成功率或真实文件重写；它们的 fixture exit 0 明确表示成功暴露问题，不能被转述为产品通过。
- 公开参照中可借鉴明确终态、统一执行合同和可重建记录；本次没有重新审计 Codex/Hermes 的内部 loop 或 DeepSeek 的全部实现，对未读取的恢复算法、预算保证和生产成功率保持未知。不以它们的接口文档推断 My Mate 已达到或必然达不到生产 parity。

## 本次验证与退出条件

[进程内检查](C:/project/my-mate/tmp/astra-loop-validation-20260915/inprocess-check.mjs) 及 [原始结果](C:/project/my-mate/tmp/astra-loop-validation-20260915/inprocess-result.log) 已保存。命令：`node --experimental-sqlite --import ./services/runtime-worker/node_modules/tsx/dist/loader.mjs tmp/astra-loop-validation-20260915/inprocess-check.mjs`。它独立调用生产 adapter/SDK Harness 并断言现有缺陷，共检查 failed、interrupted、fileChange、耗尽预算四项；exit 0 不是修复通过。

另尝试在独立 tmp 工作区重跑原 Harness fixture，Node 子进程 spawn 被本地环境以 `EPERM` 拒绝，故没有把该次执行记为有效 Harness 复测。这不是观察到产品缺陷，也没有发生自动审批拒绝。既有 [原 fixture](C:/project/my-mate/tmp/re-review-loop-astra-native/check.mjs) 与 [结果](C:/project/my-mate/tmp/re-review-loop-astra-native/result.log) 已阅读并和生产源码核对。

本轮没有完整 Worker→Hub→checkpoint→DAG→UI 动态验收，没有外部模型调用。修复后的退出条件应包括：failed/interrupted 带 partial text 不成功；fileChange 中断后恢复能识别已做/未知副作用；同一剩余预算在 Direct、Claude Worker、Codex Worker 的准入和最终状态一致。现有普通 adapter/harness 测试及历史通过数字不能替代这三条跨边界验证。
