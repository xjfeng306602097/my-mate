# Agent Loop / Runtime 当前工作区复评（2026-09-15）

结论：Direct 已具备较完整的工具准入、预算、完成契约和持久化续跑机制；Worker 已修复若干重要的取消/重放/能力边界问题，但并不具有与 Direct 等价的完成契约，且仍有零预算失真及最终答案截断。当前源码不能被评价为“所有路径统一的成熟 Agent Loop”。本轮不修改产品代码，不执行真实 Provider、真实 Worker 或真实配置脚本。

适用范围：当前 `C:/project/my-mate` 未提交工作区；不从历史报告推定现状。仅审查 Loop、Agent turn、Worker harness、相关 checkpoint/recovery，不包含数据库总体架构和竞品外部证据。未发现适用 AGENTS.md。采用 ponytail 的最小修复原则。

## 实际调用链与能力边界

- `C:/project/my-mate/services/control-plane/src/app.ts:10015` 的 streamSessionConversationTurn 获取/复用会话 lease、续租并把失去 lease/用户停止转换为 AbortSignal。`app.ts:10100` 根据 session.metadata.execution_boundary 分流；Worker 调用 RuntimeWorkerConversationTurnDispatcher，其他调用 runSessionConversationTurn。
- Direct 经 app 的 turn attempt/自动续跑进入 `C:/project/my-mate/services/control-plane/src/conversation-provider.ts:3908`（流式）或 `:4598`（非流式）的 provider/tool loop，共享 runConversationToolCalls（`:3184`）和 completionContractForReply（`:2627`）。两个大循环仍独立维护，但不能仅据重复代码判缺陷。
- Worker 路径经 `C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:512` 构造 envelope，再通过 WorkerRuntimeDispatcher、Worker harness、规范化 evidence/event 返回消息和 checkpoint。DAG 通过 `C:/project/my-mate/services/control-plane/src/app.ts:10790` 包装同一 streamSessionConversationTurn，并在子会话 metadata 中指定 Worker boundary。
- 有限预算：`C:/project/my-mate/services/control-plane/src/worker-runtime-dispatcher.ts:290` 在分配 lease 前拒绝不支持 pre-tool admission 的 harness；`:355` 再检查 Worker 实际广告能力。Codex/opencode 等不透明 Worker 并未在 conversation 路由自动变成 Direct。指定 Worker 时当前行为是明确失败，这符合显式 boundary 的 fail-closed 设计，应作为功能限制解释，不能重报旧的“有限预算仍正常执行”或声称已有自动 Direct fallback。

## 仍存在的三个可复核缺陷

### 1. P1：零工具预算被编码为无限预算

定位：`C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:259`：`max_tool_rounds: input.maxToolRounds || null`。下游有限预算检测见 `C:/project/my-mate/services/control-plane/src/worker-runtime-dispatcher.ts:65`。

触发：Worker turn 调用者传入 `maxToolRounds: 0`，例如预算耗尽后只允许最终答复的阶段。0 是有限且无余量的约束，但 envelope 变成 null，finiteToolBudget 判断为 false。

后果：跳过不支持有限预算的 harness 拒绝逻辑；支持预算的 harness 也收到无限预算。上层要求“零工具调用”的约束在 Worker 边界丢失。

最小修复：用 `?? null` 保留 0，并对预算值做明确的 finite/非负校验。若 Worker 不支持零工具最终答复，应明确拒绝，不能转成无限预算。

验证：覆盖 undefined、0、1、已消耗等于上限四种输入；0 必须保留或在 dispatch 前拒绝，并断言没有工具副作用和 lease 分配。本轮复现已确认 0 在当前真实 envelope 中变为 null；没有调用真实工具。

### 2. P1：Worker 将正常 provider terminal 误当任务完成，丢弃失败动作

定位：`C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:683` 只把 tool_result 映射为进度；`:717` 只验证 completed 和出现过输出；`:735` 无条件保存 satisfied，且成功/失败动作 ID 都是空数组。恢复路径 `:468` 也无条件 satisfied，并把恢复工具结果（含失败结果）的 ID 放入 successful_action_ids。

触发：必需的写入工具返回 `is_error: true`，模型随后给出正常终止的解释文本（如“Could not write file”）。Claude adapter 把工具失败作为 tool_result，不会自动等同 provider terminal error；`C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:57` 的 completion_contract 仅由 terminalOutcome 推导。

后果：所请求的操作失败，但会话 checkpoint=completed、completion_contract=satisfied、failed_action_ids=[]。与 Direct 在 `C:/project/my-mate/services/control-plane/src/conversation-provider.ts:2693` 拒绝 unresolved execution failure 的语义不一致，会误导上游完成状态与后续验收。

最小修复：Worker 收集/恢复规范化的动作结果，在终态前应用同一完成契约判定；至少阻止未解决执行错误、未配对 tool_call 与 requires_review 被标 completed，并保留实际成功/失败动作 ID。不要简单将所有历史失败永久否决，应允许后续成功动作解决失败，与 Direct 现有规则一致。

验证：失败写入后模型正常 terminal 必须 incomplete/blocked；成功重试后可以 satisfied；中途缺失 result 必须 waiting_human；恢复后不得把失败 ID 写入 successful_action_ids。本轮以当前 dispatcher 和持久化 stores 复现 failed write 后 satisfied/空失败 ID/completed checkpoint。

### 3. P2：Worker 最终会话答案在 2,000 字符处截断

定位：`C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:107` 构造 handoff 的 summary 为 `input.output.slice(0, 2000)`；`C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:723` 优先用 handoff 的 summary 作为持久化 assistantMessage 正文。

触发：原生 Agent harness 返回超过 2,000 字符的答案。完整答案通过 model_text evidence 流式到达，也写在 agent-output.txt，但 terminal 路径保存的是短 summary。

后果：用户实时看到全文，刷新/查看历史后最终答案缺失后半部分，checkpoint progressSummary 同样截断。当前恢复路径反而会优先聚合完整 model_text，进一步造成正常完成和恢复完成结果不同。

最小修复：最终会话正文取有完整性边界的完整 output/evidence 或受控读取 content_ref；summary 仅保留作为摘要。可复用本文件已有 recoveredWorkerOutput，但需确保它只拼接当前最终答复而非把工具前说明也当最终答案。

验证：让真实 buildAgentHarnessResult 生成含末尾唯一标记的 >2,000 字符输出，再跑 Worker conversation 消费链；实时流、持久化正文、恢复正文都应保留末尾标记。本轮 dispatcher 复现使用与该真实 handoff 构造一致的 clipped summary，确认流完整、持久化答案恰好 2,000 字符且丢失末尾标记。

## 已核实而不重复报告的旧问题

当前源码与 19 项 Worker conversation targeted 测试共同支持：accepted job 续跑重新挂接而不新建作业；unknown ACK 不自动重放；terminal 状态不被晚到 ACK 降级；有副作用的恢复要求 review；仅显式 pre-execution rejected/deferred 才有有界重试；取消能打断重试 backoff；超时后晚到 accepted 会再次发送 cancellation；已 aborted 的 turn 不 dispatch；完成后移除 abort listener；onStarted 打断恢复仍保留 durable job mapping。

此外，`C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:46` 把 incomplete 投影为 failed；`C:/project/my-mate/services/runtime-worker/src/worker-runtime.ts:82` 仅在 completed 前发成功 handoff，不再把失败结果放行给下游。以上是明确优点，不能因为本轮仍发现 Worker completion 契约偏弱而否定已修复的 terminal routing。

## 评分（0–10，架构审查尺度，非 benchmark）

| 范围 | 实现成熟度 | 验证可信度 | 支持理由与主要短板 |
|---|---:|---:|---|
| Direct Agent Loop | 7.5 | 6.5 | 共享工具执行与 completion 判定，预算和持久化续跑路径可见；流/非流两套循环增加一致性维护成本，本轮未对 Direct 全分支重新跑回归。 |
| Worker Agent Turn | 6.0 | 6.5 | durable job/evidence、lease fencing、保守重放及取消竞态已有明确实现和针对性测试；零预算与完成契约仍破坏核心语义，答案持久化不保真。 |
| 本次 Loop/Runtime 范围整体 | 7.0 | 6.5 | 工程深度超过演示级，具备可定位故障与恢复证据；跨执行边界语义尚未统一，不应宣称全面生产级等价或以现有脚本结果替代真实端到端质量。 |

验证可信度衡量证据覆盖和可重复性，不是任务成功率/能力跑分。未运行真实 Provider、Docker Worker、原生 SDK 副作用，也未执行进程重启实验，不能用这组测试证明这些部署环境下已全面可靠。

## 本轮验证证据

- 三个缺陷的确定性复现：`C:/project/my-mate/tmp/review-current/astra-loop/repro.test.ts`；日志 `C:/project/my-mate/tmp/review-current/astra-loop/repro-transpile.log`，3/3 通过。这里“通过”表示断言当前错误行为存在，绝不表示产品已修复。
- 当前 Worker conversation 测试：`C:/project/my-mate/tmp/review-current/astra-loop/current-worker-conversation.test.ts`；日志 `C:/project/my-mate/tmp/review-current/astra-loop/current-worker-conversation.log`，19/19 通过。复制现有测试仅重定向 imports，并将 resetTestRoot 替换成独立 `tmp/review-current/astra-loop/data-*` 根，业务断言未变。
- Node 22.12.0。在此沙箱常规 node --test 和 tsx/esbuild 因子进程 spawn EPERM 失败；改用 tmp 内 TypeScript transpileModule ESM loader 直接运行 node:test 模块，加载当前源码，无产品代码更改、无子进程或网络请求。预先设置独立 MY_MATE_DATA_DIR、file-json backend 和测试密钥，未使用真实配置。
- 建议下一阶段顺序：先保留零预算语义，再统一 Worker completion 判定及恢复动作分类，最后修复最终答案存储来源。每项均可独立小改，无需重建 Agent Loop 框架。
