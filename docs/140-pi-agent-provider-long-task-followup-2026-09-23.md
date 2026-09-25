# Pi Agent 对 Provider 与长任务执行的复盘

日期：2026-09-23  
参考版本：Pi Agent `badlogic/pi-mono` commit `81274f0e18279035abee8c590867a8064665846a`  
用途：记录可复用的设计差异、已落地修复和后续长任务优化边界。

## 结论

Pi Agent 最值得借鉴的不是某个 Provider 适配器，而是清晰的责任边界：

1. Provider stream 只负责一次请求和事件流。
2. Agent loop 负责 turn、工具执行、steer、follow-up、continue 和终态。
3. Session/compaction 负责可恢复历史，不把摘要当作唯一事实源。
4. 输出被 `length` 截断时，疑似完整但不可信的工具调用不得产生副作用。
5. 取消信号必须在每个工具效果边界重新检查。

My Mate 已有 Provider fallback、权限投影、Action 审计、DAG 和 Artifact 治理。继续实施后，`conversation-provider.ts` 的 generate 和 stream 已共用 `runProviderConversation`，仅单次 HTTP/流式传输不同；本报告不据此判断其整体质量超过 Pi。

## 本轮已落地

### 1. 截断工具调用不再执行

位置：`services/control-plane/src/conversation-provider.ts`

当 Provider 返回 `finish_reason=length` 且包含工具调用时，系统返回 `provider_output_truncated` 工具错误，不调用 `toolExecutor`。下一轮 Provider 可以根据该结果重新发起完整调用。Responses 的 `max_output_tokens` 优先于 function call 的存在；缺失终态和过滤终态同样禁止执行。只有同工具、相同规范化参数的成功重试才能消除旧的截断失败，其他写入不会替它完成。

这避免了以下风险：模型输出只写出部分参数，但 JSON 恰好可以解析，随后错误地执行 Workspace、Artifact、Command 或 DAG 操作。

### 2. 同批次取消后的工具调用不再启动

`runConversationToolCalls` 在每个调用前重新检查 `AbortSignal`。如果前一个调用触发取消，后续调用只生成 `operation_aborted` 的结构化结果，不再启动新的副作用。

### 3. 压缩前持久化原文和授权回读地址

位置：`services/control-plane/src/conversation-provider.ts`

模型生成的摘要现在要求使用 Goal、Constraints、Progress、Decisions、Next Steps、Critical Context 等明确区段，并优先保留约束、路径、标识符、错误和 locator digest。

复查发现，第一轮的 `Durable User Requirements` 区块仍会按长度裁剪，而且单独生成该区块并没有创建原文快照。因此本轮移除了这段实现：历史压缩成功后，先复用 Context Snapshot Action 保存完整用户消息，再推进 summary cursor；模型收到可验证的 action/digest/reader 地址。这个机制保证原文可找回，不保证模型一定主动读取或遵守所有约束。

### 4. 共享推进循环

`streamProviderConversationReply` 与 `generateProviderConversationReply` 都调用同一个 `runProviderConversation`，共用工具预算、重试状态、能力投影、压缩、恢复、completion contract 和错误证据。非流式传输仍发送原来的 JSON 请求，不强制改用 SSE。

合并同时消除了非流式路径缺少 `reusableActionIds`、把累计 input usage 当作 active context、未输出部分兼容重试证据等差异。只读 checkpoint replay 不消耗新的工具执行额度；token 预算按压缩后实际准备发送的上下文估算，避免在压缩前错误结束长任务。

## 验证

第一轮 `conversation-provider.test.ts` 的 56 项通过，只覆盖了当时的用例，不能证明所有协议的截断边界已经完善。继续实施的证据、范围和剩余工作见 [共享 Provider loop 验收](./141-provider-loop-unification-2026-09-23.md)。新增协议矩阵覆盖真实 SSE 帧与 JSON 响应的解析入口；测试 Provider 为确定性桩，不宣称真实模型或 Electron E2E。

## 与 Pi 的差异和后续顺序

| 优先级 | 方向 | 当前状态 | 最小验收 |
|---|---|---|---|
| 已完成 | 统一 generate/stream 的内部 loop | 同一个 `runProviderConversation` | JSON/SSE 协议矩阵、恢复与预算测试 |
| P0 | 结构化 turn 事件 | 已有 round timings、reasoning 和 tool progress，事件模型仍分散在 Control Plane | 为 turn_start、provider_request、tool_start/end、compaction、turn_end 建统一内部事件 |
| P1 | 长任务 durable queue | 已有 checkpoint、snapshot、resume 和 DAG lease | 支持 steer/follow-up 的持久 inbox，重启后只消费一次并保留 operation id |
| P1 | Compaction 独立策略 | 已有 context engine 和 Provider 压缩 | 将 summary、retained tail、原文 locator、file operation facts 作为独立版本记录 |
| P1 | Provider retry/abort 账本 | 请求层已有 retry，工具 Action 有审计 | 将每次 Provider attempt 的 request id、重试原因、abort reason 写入同一 round evidence |
| P2 | 工具并行策略 | 当前 Control Plane 主要按批次执行，部分入口支持并行 | 引入显式 sequential/parallel 策略，并在取消、超时、未知副作用下统一收敛 |

## 不应直接照搬 Pi 的部分

- Pi 的单 Agent Session 模型不能替代 My Mate 的持久 DAG、租约 fencing 和多租户权限契约。
- Pi 的 compaction summary 不能作为 My Mate 的完整事实源；My Mate 必须继续保留 Action、digest 和授权分页回读。
- Pi 的本地工具 durability 设计不能自动满足 My Mate 的 Docker、Artifact 和桌面授权边界。

后续已落地服务端 follow-up inbox，将排队接受、投递、取消、恢复和执行身份串成完整链路，详见 [服务端持久会话队列](./142-durable-conversation-inbox-2026-09-23.md)。轮内 steer 与逐条附件版本冻结仍未实现。
