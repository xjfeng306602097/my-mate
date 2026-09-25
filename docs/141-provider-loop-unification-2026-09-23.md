# Provider loop 合并与长任务边界验收

日期：2026-09-23

## 改动结果

两个入口 `generateProviderConversationReply` 和 `streamProviderConversationReply` 现在共用一个 `runProviderConversation`。该函数负责整个调用期间的预算、fallback、安全工具执行、压缩、续写、能力投影、checkpoint 证据及终态。单次请求分别由原有 JSON 和 SSE 适配器处理，保留 Provider 协议兼容性；没有增加 Pi 依赖或新的框架层。

实现：[conversation-provider.ts](../services/control-plane/src/conversation-provider.ts)。

修正的行为：

- Responses 的 `incomplete/max_output_tokens` 不再被 function call 覆盖成正常工具调用。流到 EOF 却没有可信终态，也不能启动工具。
- 截断后的重试按工具名与规范化参数匹配；另一个文件的同名写工具不能解除原任务失败。截断的桌面工具不会占用真正的应用启动次数。
- 取消会在进入循环、每个工具效果边界及结果返回后检查；已完成工具结果保留在 partial evidence 中，未开始工具不会继续执行。
- 非流式路径也可复用受授权 checkpoint 的只读 Action；缓存回放不消耗新的执行次数。
- `active_context_tokens` 表示当前请求的输入，累计 usage 保持独立。压缩先于下一轮 token 预算判断，预算估算使用压缩后的上下文。
- 历史摘要成功后，完整用户原文先保存到 Action 快照链，再更新 summary cursor。长消息尾部约束和 digest 可以通过同 Session 授权分页回读；跨 Session 读取被拒绝。

## 可复核测试

[provider-loop-unification.test.ts](../services/control-plane/test/provider-loop-unification.test.ts) 覆盖：

| 场景 | 范围 | 验收断言 |
|---|---|---|
| 截断写入与重试 | Chat Completions / Responses / Anthropic × JSON / SSE | 首次工具执行数为 0；完整重试才执行 |
| 同工具不同参数 | 同上 | beta.md 成功不能解除 alpha.md 截断失败 |
| 缺失终态、内容过滤 | 同上 | 0 工具效果，明确失败 |
| 批次中途取消 | 同上 | 只执行第一个工具；保存其成功证据；不再发 Provider 请求 |
| 历史压缩 | generate / stream | 模型摘要故意省略约束，完整原文仍可分页回读；拒绝跨 Session |
| checkpoint replay | generate / stream | 复用生产只读工具 Action；原执行预算仍允许一次新读取 |
| 压缩与预算 | generate / stream | 原上下文超过额度，压缩后能在额度内完成 |

验证命令与最终结果记录在 [verification.json](../output/provider-loop-unification-20260923/verification.json)。日志和源码哈希一并保存，避免把更早的 56 项测试当作当前版本证据。

本次验证结果：根目录 `npm run check` 通过；Control Plane `npm test` 的 227 个测试文件全部通过，其中包含新增的 36 项协议与恢复回归用例。测试针对当前含历史未提交改动的工作区，不代表干净提交或安装包的发布验收；测试后仅移除了源码末尾多余空行。

## 持久消息队列：本轮调查与后续实现

本节记录 loop 合并时的调查；后续已实现的 follow-up inbox、验证与范围边界见 [服务端持久会话队列](./142-durable-conversation-inbox-2026-09-23.md)。轮内 steer 尚未实现。

现状：Studio `enqueueConversationMessage` 把消息存入 workspace/session 对应的 sessionStorage。`drainConversationQueue` 在桌面在线时逐个发送；服务端 `conversation-request-receipt-store.ts` 记录 accepted/terminal、请求 digest、lease 与 checkpoint。已有幂等回执解决的是接收后的恢复，不能保证未投递队列在桌面关闭后继续执行。

下一阶段的具体边界：

1. 服务端按 workspace/session/request_id 接受队列项，冻结 content、model、Provider、attachment 引用、提交身份与 digest；同 ID 不同内容必须拒绝。排队接受与执行接受分开，不能提前宣称 started。
2. follow-up 在上一轮终态后开启新 Turn；steer 在模型请求之间的安全边界消费。steer 改变任务意图时必须重新计算 completion context 和 capability projection，不能只给现有 history 追加文本。
3. 复用 Turn lease/fencing 和 request receipt。inbox claim 绑定 lease generation；重启后先查 receipt/checkpoint。存在不确定副作用的项进入 recovery_required，禁止当作从未执行自动重放。
4. 实际执行时重新验证用户/工作区权限和 Provider 访问。排队时的授权不是永久授权；禁止用后台系统身份扩大调用者权限。
5. UI 只把服务端确认的项显示为已排队，并支持取消待投递项。sessionStorage 旧项用原 request_id 对账迁移，服务端未确认前不删除原项。
6. 验收覆盖双进程抢占、接受后崩溃、receipt 写入前后中断、撤权、取消与消费竞态、桌面关闭及重开。对外承诺是幂等接受和受控恢复，不能笼统承诺外部工具副作用 exactly-once。

本轮没有修改 UI 队列投递协议，没有重新生成 Electron 安装包，也没有做真实 Provider 长任务验收。

## Pi 参考版本

固定 `81274f0e18279035abee8c590867a8064665846a`，仅参考源码机制：

- [共享 agent loop](https://github.com/badlogic/pi-mono/blob/81274f0e18279035abee8c590867a8064665846a/packages/agent/src/agent-loop.ts)
- [steer 与 follow-up 队列](https://github.com/badlogic/pi-mono/blob/81274f0e18279035abee8c590867a8064665846a/packages/agent/src/agent.ts)
- [compaction](https://github.com/badlogic/pi-mono/blob/81274f0e18279035abee8c590867a8064665846a/packages/agent/src/harness/compaction/compaction.ts)

本轮没有重新拉取 Pi 最新主分支，也没有运行 Pi 的完整测试。
