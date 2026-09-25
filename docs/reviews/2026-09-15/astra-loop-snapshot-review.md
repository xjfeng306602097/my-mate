# Agent Loop / Direct / Worker 当前快照独立审查

审查日期：2026-09-15。审查者：GPT-6 Astra。只读产品代码；仅写此报告与 tmp/review-current/snapshot-loop-*。采用 ponytail 的共享根因、最小修复原则。本报告替代上一快照在 A1/A2/A3 上的结论，但不是全系统验收或竞品实测。

当前结论：A1 的零预算丢失已修复。A2 已接入 Direct 的完成判定，失败/未配对动作不再无条件完成，但工具结果的转换仍改变语义，实际存在 live/recovery 和 Direct/Worker 差异。A3 正文取 full output 的修复有效；原始 Windows suite 的新增测试仍因 artifact 路径失败，不能宣布原 suite 全绿。Agent Loop 已具有实质的预算、准入、durable job、取消和保守恢复能力；距离跨入口、跨进程一致验收仍有差距。

## 实际架构与复用程度

Direct 流式/非流式分别在 services/control-plane/src/conversation-provider.ts:4233 与 :4888 调用同一 completionContractForReply（:2627）；工具执行同样共享，但外层循环仍各自维护。Worker 正常完成（runtime-worker-conversation-turn.ts:828）与完成恢复（:521）现在都经过 workerCompletionContract（:217），后者调用 Direct helper。这是真正的代码复用，不再是旧版“Worker 无条件 satisfied”。然而调用同一函数不等于同一语义：输入工具名、结果结构和上下文参数仍不同。

Worker 的 durableToolRecovery 从持久 evidence 重建工具结果；accepted/running 作业复挂原 job，unknown ACK 不盲目新建重放，副作用不确定或 requires_review 时要求 review。pre-execution rejected/deferred 才有有界重试；超时、取消、晚到 ACK、回调异常等已有针对性测试。跨进程重启和真实 Provider 副作用未在本轮执行。

有限预算 Worker 仍 fail-closed：worker-runtime-dispatcher.ts:65–98 判定预算与 harness 准入能力，:355 校验实际 Worker 广告的 pre_tool 能力。local、Claude/GLM agent-sdk 可进入支持分支；不透明 native/command 并非默认自动回退 Direct。runtime-worker-conversation-turn.ts:596 明确构造 docker-worker job。默认受支持路径是独立 Docker Worker，不应把此处解释为本机 Windows native Worker 已全面支持。

## 已验证修复

### A1：零预算与非法预算

runtime-worker-conversation-turn.ts:253 对 maxToolRounds 做有限、非负整数校验，:319 用 ?? null 保留零值。当前测试已验证 0 留在 envelope，负值被拒绝。源码也拒绝 NaN、Infinity、小数；本轮没有逐个额外动态覆盖这些值。这里只证明 envelope/入口语义；不以 mock dispatcher 证明原生 SDK 在零预算下绝无副作用。

### A2：基础完成契约与恢复动作分类

当前现有测试验证失败 action => incomplete、未配对 action => blocked，checkpoint 均 waiting_human；同一个 action ID 后续成功结果覆盖先前失败，恢复按真实失败/成功分类，而不再把失败写入 successful_action_ids。新增独立恢复检查：中断后 job 已 durable completed，失败 write action 仍在 failed_action_ids，successful_action_ids 为空，checkpoint waiting_human，完整 2,200+ 字正文保留。

“同 ID 后续成功”不等于一般模型重试；模型重试通常产生新的 tool/action ID。不要据现有测试名称就宣称一般 retry resolution 已验收。

### A3：full output 的正常完成链

services/runtime-worker/src/harness/agent-result.ts:107 将 full output 与 2,000 字 summary 同时保留。runtime-worker-conversation-turn.ts:70–82 优先读取 content.output，恢复 :183–199 同样优先显式 handoff final output。独立检查真实 buildAgentHarnessResult -> conversation dispatcher -> listSessionMessages，全文尾标记保留。

上述检查仅为 Windows fixture 中传给 builder 的 job 副本替换 run/node ID 中的冒号；没有改产品代码，没有 mock builder 返回值。其余 23 项原 suite 断言保持不变，结果 23/23。该结果证明 full output 消费语义；不替代下面保留的原 suite 失败。

## 仍有缺陷

### P1：native tool_result 缺少 name 时，live 覆盖已知工具名，恢复却保留

定位：runtime-worker-conversation-turn.ts:47–56 的 toolPayload 无 name 时返回 evidence.summary；:773–778 使用该非空 fallback 覆盖 prior.tool_name。相反 durableToolRecovery（:137–174）在结果 evidence 上保留 call 的工具名。真实 Claude adapter 在 services/runtime-worker/src/provider-adapters/claude-sdk.ts:86–96 输出 id/output/is_error，确实不带 name，并把 summary 写成 “Tool result for <id>.”。

触发与实证：先 tool_call(name=web_fetch)，再采用上述真实 adapter payload 形态的失败 tool_result，最后交付解释性终态。live 得到 incomplete / waiting_human；相同 evidence 的 completed recovery 得到 satisfied。原因是 Direct helper 在 conversation-provider.ts:2657–2664 对 web_fetch 等 observation 工具失败有非阻断规则，而 live 丢失名称后不再命中。同类问题也影响其他依赖工具身份的 completion 规则和进度显示。

证据：snapshot-loop-directed.test.ts 第三个测试及 snapshot-loop-directed.log 的 NATIVE RESULT IDENTITY，断言两条路径结果不同，已通过复现。这里 pass 表示缺陷被确定性复现，不是修复通过。

最小修复：tool_result 无显式 name 时优先已配对 call 的 prior.tool_name；只有无任何 call 身份时才回退 summary。统一 live 与 durable 的规范化输入。退出条件：真实 Claude adapter 产出的失败 observation / 失败 mutation / 成功结果分别经 live 和 recovery，合同状态与 action IDs 相同。

### P2：结果包装丢失顶层 code，破坏 Direct 已支持的新 ID 授权重试

定位：runtime-worker-conversation-turn.ts:203–214 把结果重包装为 content={ok,result}。Direct 在 conversation-provider.ts:2680 与 :2844–2871 用顶层 result.content.code 识别先前 workspace_apply_operations 授权失败，并允许后续成功写入解除它。

触发与实证：first action 为 workspace_write_not_authorized，随后 retry action（不同 ID）成功。相同结构化逻辑结果送 Direct helper => satisfied；Worker 映射后 => incomplete、checkpoint waiting_human。两边均保留 first 失败与 retry 成功 ID，差异是 resolved 状态，不能简单删除历史失败 ID 来修。

证据：snapshot-loop-directed.test.ts 第一项、日志 DIFFERENTIAL，已确定性复现。该输入证明协议转换缺陷，未声称真实 native SDK 默认导出 control-plane 同名 workspace_apply_operations；native 名称映射与真实 provider 形态仍需入口测试。

最小修复：在规范化处保留结构化工具结果用于 completion 的顶层 code/message/ok 等语义，与 Direct 使用的 ConversationToolResult.content 对齐；保持原始结果可追溯。退出条件：不同 ID 的授权失败->授权成功重试在 live、恢复、Direct 三路径一致。一般临时 mutation 失败后的新 ID 成功，当前 Direct helper 也没有通用“解决关系”；应明确因果关联规则，不能按同名工具后一条成功就抹掉全部失败，也不能把该能力写成已完成。

## 实现存在，但未验收

1. Worker wrapper 仍硬编码 finishReason=stop、continuationLimitReached=false、toolRoundLimitReached=false（:223–229），未传 Direct 的 userRequest/requiresWebEvidence/priorUnresolvedDelegationFailureActionIds/durableOrchestrationContext。Direct 对应调用见 :4233–4246、:4888–4901。共享函数不证明这些语义已跨入口覆盖。不同 runtime 是否可提供所需信息，要通过 capability 与 evidence 明确支持边界；本轮不把每个缺省参数单独报成已复现线上 bug。
2. 原始 23 项 suite 为 22 pass / 1 fail。失败发生在真实 builder 的 fs.mkdirSync（agent-result.ts:26），job 的 conversation-worker:... / conversation-turn:... 被直接当目录，Windows ENOENT；失败时尚未运行 full output 断言，之后悬空 turn 又 timeout。默认目标 docker-worker/Linux 可使用冒号，未找到本入口支持 Windows native 的充分证据，因此本报告将其列为 Windows fixture/验收可移植性阻断，不冒称已证实生产路径 bug。最小测试修复为 Windows 安全 fixture ID，或在受支持 Linux Worker 环境跑原始链；若后续正式支持 Windows native，则产品 artifact 路径也须编码，已有 evidence-normalizer.ts 的 safePathSegment 可供复用。
3. full output 恢复检查使用真实 stores、人工 durable handoff evidence，证明消费者可恢复其全文；尚未验证真实 Worker->Hub 对所有 harness 的 terminal handoff 持久化形态、超大 payload 外置、进程崩溃时事件顺序。不能把这一检查升级成端到端恢复全文已经全面验收。

## 评分与证据尺度

| 范围 | 实现 /10 | 证据 /10 | 判断 |
|---|---:|---:|---|
| Direct Agent Loop | 7.5 | 6.5 | 已有预算/准入/契约/持久化续跑；本轮仅定向比较共享 helper，未重跑全部 Direct 分支。 |
| Worker Agent Turn | 7.0 | 6.5 | A1/A3 和基本失败闭合已改进，取消/ACK/重放机制有定向证据；真实结果形态导致 live/recovery 差异，尚未跨进程验收。 |
| Loop / completion / recovery 整体 | 7.2 | 6.5 | 超出演示级实现，具备实际恢复机制；不能评为所有入口统一的成熟生产 Agent Loop。 |

证据标尺：4 为主路径，6 为定向恢复/故障实验，8 需跨入口与跨进程实测，10 需生产 benchmark。分数不是任务成功率。旧报告、官方 Codex/Hermes 文档与本地 DeepSeek 数据由主报告归并；本审查没有运行任何竞品 benchmark，不能据源码审查声称模型/产品能力超过竞品。

## 可重跑证据

- tmp/review-current/snapshot-loop-current.test.ts / .log：当前 suite 仅重定向 imports 与独立数据根，原测试逻辑 22/23，保留完整 ENOENT 与 timeout 证据。
- tmp/review-current/snapshot-loop-safeids.test.ts / .log：仅 A3 builder 的 job 副本使用 Windows 安全 run/node IDs，23/23。
- tmp/review-current/snapshot-loop-directed.test.ts / .log：3/3；两个语义差异复现，一项 durable completed 恢复正文与失败动作验证。
- tmp/review-current/snapshot-loop-loader.mjs：TypeScript transpileModule loader，加载当前真实源码；Node 22.12.0，--experimental-sqlite --experimental-loader，直接执行 node:test 模块，无 Provider 网络或真实 Worker。
- 独立 MY_MATE_DATA_DIR=tmp/review-current/snapshot-loop-*，file-json backend，明确测试密钥；产品/真实配置不写。该方式做行为验证，类型检查以 root 独立 CP/Worker check 记录为准。

建议后续先补工具结果规范化的一处共享根因，再验收不同 ID 重试与实际 adapter 的 live/recovery 一致性，最后完成原始受支持 Worker 环境下的全文和进程重启实验。无需另造 Agent Loop 框架。
