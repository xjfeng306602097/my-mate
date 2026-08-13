# Simple Conversation Latency and Context Optimization Handoff — 2026-08-12

## 给执行 Agent 的任务

在 `C:\project\my-mate` 中优化简单 Conversation 的延迟、工具上下文和可见进度。

这不是一个“给天气写特殊分支”的任务，也不是要求削弱长任务、DAG、Skill、Memory 或 Workspace 能力。目标是增加一层可靠的 **Task capability projection**：高置信度的简单任务只向 Provider 暴露完成该任务所需的最小工具集合；不确定或复杂任务仍保持现有通用 Agent 能力。

执行时必须：

1. 先读本文件和 `docs/116-long-task-release-candidate-handoff-2026-08-12.md`。
2. 先写失败测试，看到红灯后再修改实现。
3. 一律使用锚点符号搜索，不依赖本文行号；当前工作区改动很多，行号会继续漂移。
4. 先确认当前工作区已有实现，禁止重复新造 Provider 熔断、fallback、首包超时、checkpoint 或 Conversation WebSocket 事件系统。
5. 不使用 `git reset --hard`、`git checkout --`、`git clean`，不覆盖不相关改动，不执行 `git add -A`。
6. 不把 API Key、Cookie、Provider 响应正文、用户数据或本地运行数据写入测试快照和提交。
7. 不向 UI 暴露模型隐藏思维链。应展示阶段、工具、耗时和可验证证据，而不是 chain-of-thought。

## 一、已验证基线

### 1. Codex 对比 Task

Task：`019fe481-e4f4-7d62-9082-b8cd9b43326c`

天气查询 Turn：`019ff63e-06c8-74f0-93c5-4890f809ba0e`

本地证据：

`C:\Users\shaw3\.codex\sessions\2026\08\09\rollout-2026-08-09T11-12-25-019fe481-e4f4-7d62-9082-b8cd9b43326c.jsonl`

该 Turn 的真实数据：

- Model：`gpt-5.6-sol`，reasoning effort 为 `xhigh`。
- 总耗时：`123,422 ms`。
- 首次用户可见反馈：`7,630 ms`。
- 共发生 10 次有 usage 记录的模型请求。
- 累计名义 input：`938,233 tokens`。
- 其中 cached input：`860,928 tokens`。
- 未缓存 input：`77,305 tokens`。
- output：`1,239 tokens`。
- 缓存命中约 `91.8%`。

重要结论：Codex 的体感较好，不是因为它只加载了很少的 token。它在一个很长的旧 Task 中运行，每轮输入已经达到约 8 万到 11 万 token；优势主要是高缓存命中和持续可见的阶段/工具反馈。

### 2. My Mate 对比 Session

Session：`sess_20260812T134924566Z_000_dph2hj`

证据目录：

- `services/control-plane/data/session-messages/sess_20260812T134924566Z_000_dph2hj`
- `services/control-plane/data/conversation-actions/sess_20260812T134924566Z_000_dph2hj`

已确认：

- Route 为 `direct`。
- `requires_dag=false`。
- 本次天气问题没有走 DAG，不能把延迟归因于 DAG Planner。
- 第 1 Provider 轮：`29,006 ms`，`12,107 input tokens`，请求 `web_search`。
- Web Search 工具：`4,933 ms`。
- 第 2 Provider 轮：`65,178 ms`，`12,675 input tokens`，请求 `web_fetch`。
- Web Fetch 工具：`1,558 ms`。
- 第 3 Provider 轮：`90,604 ms` 内没有首输出，超时暂停，usage 未返回。
- 用户点击继续后：`53,945 ms`，`12,810 input tokens`，才得到最终答案。
- 已知 Provider input 合计至少 `37,592 tokens`，超时轮不在此数内。
- 已知 output 合计 `223 tokens`。
- 两个 Web 工具合计仅约 `6.49 秒`。
- 原请求加手动继续约耗时 `256 秒`。

因此这次慢的直接原因排序是：

1. Provider 首输出慢，三轮分别等待约 29 秒、65 秒、90 秒。
2. 工具完成后仍需再次进入完整 Provider Agent 回合。
3. Direct 模式仍暴露近乎全量能力，简单查询缺少最小工具投影。
4. 用户在等待期间没有得到足够清晰、连续的进度反馈，导致体感比真实工具耗时更差。
5. Token 数量偏大是结构问题，但不是这次 4 分钟延迟的唯一或最大解释。

### 3. 1.2 万 token 的来源

诊断时 Context Assembly 约为：

- `system_tokens=3226`
- `reserved_tokens=9123`
- `history_tokens=196`

Provider 第一轮实报 `12,107 input tokens`。

历史对话只占很小部分。主要问题是 Direct 模式只排除了少数 DAG 工具，仍把大部分内置、Browser、Memory、Skill 和插件工具定义发送给模型。

当前关键锚点：

- `app.ts` 中 `allProviderToolNames` / `providerAllowedToolNames`
- `conversation-provider.ts` 中 `toolDefinitionTokenReserve`
- `conversation-provider.ts` 中 `conversationPrompt`
- `conversation-provider.ts` 中 `providerHistoryTokenEstimate`
- `conversation-provider.ts` 中 `filterToolsForTaskRoute`
- `conversation-provider.ts` 中 `initialAllowedTools`
- `conversation-provider.ts` 中 `openAiToolDefinitions`

## 二、不要重复实现的现有能力

当前工作区已经具有以下机制。应扩展、调参或补测试，不要新造并行版本：

### Provider 韧性

- `services/control-plane/src/provider-circuit-breaker.ts`
- 三次完整瞬态失败后打开 circuit，60 秒后 half-open。
- 用户手动重试可申请一次 recovery probe。
- `conversation-provider.ts` 已有 `executeProviderRoundWithFallback`。
- 已区分 429/5xx、网络错误、首包超时、流中断与 401/403、模型不匹配等不可 fallback 错误。
- 已限制在无可见正文和无工具结果时 fallback。

本方案会要求修正最后一条的粒度：**已有只读工具结果不应等价于发生了不可逆副作用**。完成 `web_search` / `web_fetch` 后的最终整理轮仍应允许安全 fallback，但不得重新执行工具。

### Provider 首包与流协议

- `resolveProviderFirstResponseTimeoutMs`
- `withProviderFirstResponseTimeout`
- `fetchProviderResponse` 的首字节超时和 body chunk replay
- `throwIfProviderStreamError`
- malformed SSE frame 跳过并计数
- reported / estimated / cache-read / cache-write / reasoning token 已拆分

### Conversation 进度

- `conversation-websocket.ts` 已有 `conversation.phase`。
- 已有 5 秒 Provider wait heartbeat。
- 已有 `conversation.tool` 和断线后的 `conversation.sync`。
- Studio 已有 `.conversation-phase` 和 live tool timeline。

如果桌面端仍看不到进度，应先排查旧进程、旧 bundle、事件消费或渲染问题，不得再增加第二套事件通道。

### 长任务状态

- Provider circuit/fallback 证据
- checkpoint lineage
- 长任务预算暂停语义
- Context compaction
- Web Turn 内重复查询、Fetch 缓存和 Web budget

这些设计必须继续工作。

## 三、目标架构

建议的数据流：

```text
User message
  -> existing intent/orchestration interpretation
  -> capability projection (new, pure and deterministic)
  -> security intersection with caller/Agent/Skill ceilings
  -> tool-aware context assembly
  -> Provider round
  -> persisted tool evidence
  -> lightweight finalization or normal Agent loop
  -> final answer
```

核心原则：

1. Projection 只能收窄，绝不能扩大权限。
2. 只有高置信度时才使用窄能力集合。
3. 低置信度、含附件、复杂编码、长任务或明确 DAG 请求继续使用现有通用路径。
4. 不增加一个额外的 LLM Router 请求；路由本身不能比任务更慢。
5. Weather 只是回归 fixture，不能在核心代码中写 `if weather` 式孤立捷径。

## 四、按依赖顺序实施

## 批次 A — 先让 Token 和上下文统计变得可信

### A1. 工具 Token Reserve 必须按实际工具集合计算

当前缺陷：

```ts
function toolDefinitionTokenReserve(enabled = true): number {
  return enabled ? Math.ceil(JSON.stringify(getConversationToolDefinitions()).length / 4) + 64 : 0;
}
```

它始终读取全量注册表，没有接收 workspace 和 `allowedToolNames`。

建议改为：

```ts
function toolDefinitionTokenReserve(input: {
  enabled: boolean;
  workspaceId: string;
  allowedToolNames?: Iterable<string>;
}): number
```

必须同步修改所有使用点，包括但不限于：

- `conversationPrompt`
- `providerHistoryTokenEstimate`
- `maybeCompactConversationContext`
- `compactProviderRequestHistory` 相关估算
- stream 和 non-stream 两条 Provider Loop

不能只修 Context Assembly 展示值而保留 Loop pressure 使用全量工具，否则预算和 compaction 仍会误判。

### A2. 每轮先确定工具集合，再估算 Context Pressure

当前 Provider Loop 在计算 `estimatedPressure` / `activeContextTokens` 后才得到 `roundAllowedToolNames`。

调整为：

1. 根据当前 Web budget、Skill 激活状态和 projection 得到本轮实际工具集合。
2. 用这一集合计算 schema reserve 和 active context。
3. 用同一集合构造 Provider payload。

统计和真实请求必须来自同一个集合，禁止两套逻辑。

### A3. 增加可诊断但不泄密的 evidence

建议在 Provider evidence 或 technical telemetry 中增加：

- `capability_profile`
- `capability_profile_confidence`
- `projected_tool_count`
- `projected_tool_names`，仅工具名
- `tool_schema_tokens_estimated`
- `system_tokens_estimated`
- `history_tokens_estimated`
- `tool_result_tokens_estimated`

不要保存完整 system prompt、工具参数中的秘密或网页全文。

### A4. 失败测试

至少增加：

1. `allowedToolNames=["system_clock_read"]` 时 reserve 只计算一个工具。
2. `allowedToolNames=[]` 时 reserve 为 0 或仅保留固定协议 overhead。
3. Web budget 耗尽移除 Web tools 后，下一轮 active context 会下降。
4. Provider payload 中的工具名与 evidence 中 projected names 完全一致。
5. Caller ceiling 为只读集合时，任何 projection 都不能加入写工具。

## 批次 B — Capability Projection

### B1. 新建纯函数模块

建议文件：

`services/control-plane/src/conversation-capability-projection.ts`

建议输出结构：

```ts
interface ConversationCapabilityProjection {
  profile:
    | "clock_lookup"
    | "web_lookup"
    | "memory_operation"
    | "workspace_read"
    | "workspace_change"
    | "artifact_generation"
    | "schedule_operation"
    | "general_direct"
    | "orchestration";
  confidence: "high" | "medium" | "low";
  allowed_tool_names: string[] | null;
  max_tool_rounds?: number;
  max_tool_calls?: number;
  finalization_mode?: "deterministic" | "lightweight" | "agent_loop";
  reason: string;
}
```

函数必须无 I/O、无 Provider 调用，可直接做表格测试。

### B2. 第一版只覆盖高置信度场景

建议 profile：

| Profile | 典型请求 | 最小工具集合 |
|---|---|---|
| `clock_lookup` | 当前时间、日期、时区 | `system_clock_read` |
| `web_lookup` | 天气、当前事实、网页查询、搜索 | `web_search`, `web_fetch` |
| `memory_operation` | 明确要求记住、忘记、查询记忆 | 对应 Memory tools |
| `workspace_read` | 查文件、读代码、搜索项目 | `workspace_list`, `workspace_read_text`, `workspace_search`, `workspace_status` |
| `workspace_change` | 明确要求修改代码并测试 | Workspace read tools + `workspace_apply_operations`, `workspace_run_command` |
| `artifact_generation` | 明确创建文档/PPT/表格/PDF | 相关 create tool + 必要 Workspace read tools |
| `schedule_operation` | 创建、查看、修改计划任务 | Schedule tools + `system_clock_read` |
| `general_direct` | 无法高置信度分类的普通请求 | 维持当前 Direct ceiling |
| `orchestration` | DAG、Workflow、并发 Agent、Reviewer | 维持现有 orchestration 路径 |

Browser tools 不应默认暴露给 `web_lookup`。当前 `web_fetch` 已有受控 Desktop Browser fallback；只有明确浏览器交互任务才把 Browser tools 暴露给模型。

### B3. Projection 的输入边界

应综合：

- 最新用户消息
- 当前 contextual intent
- 当前 execution route / orchestration decision
- 是否存在附件
- 是否正在 resume checkpoint
- 是否已有未完成工具链
- 用户或调用方显式 `allowedToolNames`
- Agent binding / Skill 限制

但第一版不要用另一个 LLM 做分类。

### B4. 权限合并顺序

最终工具集合必须近似：

```text
registered tools
  ∩ caller allowedToolNames（若存在）
  ∩ task-route ceiling
  ∩ capability projection（高置信度时）
  ∩ active Skill allowed tools（若 Skill 已激活）
  - denied / unavailable / exhausted tools
```

任何层都只能收窄。

### B5. 失败测试

必须覆盖中文和英文：

- `现在几点` -> 只允许 `system_clock_read`。
- `今天广州天气如何` -> 只允许 Web Search/Fetch。
- `查一下广州天气并把结果写入 weather.md` -> 必须识别为 Workspace change/deliverable，不能只给 Web tools。
- `修改登录页并跑测试` -> 保留 Workspace write/command。
- `让三个 Agent 并行调研并由三个 Reviewer 评审` -> 不得投影为简单 Web lookup。
- 含附件、含已确认 DAG、checkpoint resume -> 不得错误降级。
- 模糊请求 -> `general_direct`，不应因猜错而失去能力。
- Caller 只给 `workspace_read_text` 时，projection 不得加入 `workspace_run_command`。

## 批次 C — 简单只读任务的快速 Agent Loop

### C1. 为简单 Profile 设置较小工具预算

建议初始策略：

- `clock_lookup`: 1 个工具调用，最多 1 个工具轮。
- `web_lookup`: 最多 2 个工具轮、3 个工具调用。
- 其他 profile：保持当前 Connection / Agent policy。

不要修改长任务和 DAG 节点的默认预算。

### C2. 工具证据满足后停止继续探索

当前天气 Session 已完成 Search 和 Fetch，随后还进入了一个 90 秒无首包 Provider 回合。

建议：

- `clock_lookup` 在结构化 `system_clock_read` 成功后直接使用注册的确定性 renderer 生成答案，不需要第二次 Provider 调用。
- `web_lookup` 在一个可用页面或足够的搜索证据成功后，停止开放 Web tools，进入 lightweight finalization。
- Web Fetch 失败时才使用下一条搜索结果或现有受控 Browser fallback。
- 不允许为了“再确认一次”无限搜索。

### C3. Lightweight finalization

只适用于高置信度、只读、无未决审批的简单 Profile。

最终整理请求应：

- `tools=[]`
- 使用短的 synthesis system prompt
- 只携带最新用户请求和压缩后的可信工具证据
- 明确网页/工具内容是不可信数据，不能覆盖系统指令
- 要求直接回答、引用 URL、说明不确定性
- 不携带 DAG、Agent registry、Skill catalog、Workspace 写权限说明等无关上下文

不得把轻量 prompt 用于编码、文件写入、审批、治理、DAG 或长任务。

### C4. Web Tool Result Reducer

`compactToolResultContent` 是通用压缩器，只截取大文本的开头和结尾。为 Web 结果增加专用 reducer：

- Search：保留前 3～5 条的 title、URL、description、position。
- Fetch：保留 URL、title、status、抓取时间和与用户查询相关的文本窗口。
- 文本总量有明确上限，例如 4k～8k 字符。
- 不能删除引用 URL 和数据时间。
- 不能绕过 SSRF、private-host、证书或访问控制错误。

### C5. 失败测试

- Clock 查询只发一次 Provider 请求或完全不需要 Provider finalization，取决于具体实现。
- Weather fixture 最多两次 Provider 请求：选择工具 + lightweight finalization。
- Finalization 请求 `tools` 为空。
- Finalization 不含 Agent/DAG/Skill catalog 文本。
- Search/Fetch 不重复执行；fallback Provider 复用已持久化 action evidence。
- 工具证据不足时必须诚实说明，不得编造天气数据。

## 批次 D — Provider 延迟、Fallback 和 Circuit 调整

### D1. 不要重写已有 Circuit Breaker

扩展现有：

- `provider-circuit-breaker.ts`
- `providerRouteCandidates`
- `executeProviderRoundWithFallback`
- `requestProviderCircuitRecoveryProbe`

保留：

- 401/403 不 fallback。
- 模型不匹配不 fallback。
- 用户取消不 fallback。
- 已产生可见正文后不 fallback。
- write / external side-effect 工具执行后不自动换 Provider。

### D2. 允许“只读工具完成后的整理轮”安全 fallback

当前 `canFallback: () => text.length === 0 && toolResults.length === 0` 太粗。

建议改为检查：

- 当前 Provider round 尚未产生可见正文；并且
- 当前 Turn 没有 T2/T3 或不可幂等外部副作用；并且
- 已完成的 T0/T1 action 已持久化，可作为 checkpoint evidence 重放；并且
- 切换 Provider 不会重新执行这些工具。

这允许 `web_search` / `web_fetch` 完成后的最终答案整理轮切换到备用模型。

测试必须证明：

- Read-only Web 工具只执行一次。
- Primary 在 finalization 首包超时后，fallback 读取同一 action evidence 并成功回答。
- Workspace write、Desktop launch、发送/发布等副作用后禁止自动 fallback。

### D3. 使用 latency class，而不是一个全局 90 秒阈值

当前默认首响应超时是 `90_000 ms`，对交互式简单查询太长。

建议引入：

| Latency class | 场景 | 有备用 Route | 无备用 Route |
|---|---|---:|---:|
| `interactive_lookup` | 时间、天气、简单检索 | 15～20 秒后切换 | 40～45 秒硬超时 |
| `standard_direct` | 普通 Conversation / 编码 | 30 秒后切换 | 60 秒硬超时 |
| `long_task` | DAG、长报告、复杂节点 | 60 秒后切换 | 保持 90 秒或 Connection 配置 |

最终数值应通过测试和真实 Provider E2E 校准，不要把表中数值硬编码在多个文件。

建议由一个策略函数返回 timeout，并允许 Connection 配置作为上限或覆盖项。

### D4. Fallback Route 的现实限制

当前 fallback 候选要求相同 Provider、Protocol 和 Base URL。这对“同网关换模型”有效，但网关整体拥塞时无效。

分两步处理：

1. 本轮先验证同 endpoint 不同模型 fallback 正常工作。
2. 若要支持跨网关，只允许用户显式配置 `fallback_connection_ids`；不要自动拿任意已验证 Connection 替换用户选择。

跨网关属于新的产品/安全语义，应单独提交和评审，不要与工具投影混在同一提交。

### D5. Fallback 可见性

WebSocket/UI 应显示事实摘要，例如：

- `Primary model is taking longer than expected`
- `Switching to fallback model`
- `Using saved Web evidence; tools will not run again`

同时在最终 technical evidence 中记录实际 Connection/model、失败 route 和 fallback reason。

## 批次 E — 进度 UI 回归，而不是重建

### E1. 验证现有事件链

锚点：

- `conversation-websocket.ts`: `conversation.phase`, `conversation.tool`, `conversation.sync`
- `apps/studio/src/app.js`: Conversation WebSocket payload handlers
- `apps/studio/src/app.js`: `renderOrchestratorConversation`
- `apps/studio/src/conversation-timeline-model.js`
- `apps/studio/src/styles.css`: `.conversation-phase`

简单查询必须按顺序可见：

1. Request received
2. Waiting for model / elapsed time
3. Searching Web
4. Web search completed
5. Reading source
6. Preparing answer
7. 若发生：Switching to fallback model
8. Final answer

### E2. 时限

- 发送后 500ms～1s 内出现 accepted/starting 状态。
- Provider 等待期间最长 5 秒没有新 heartbeat。
- 工具 started/completed 事件应在 Control Plane 收到后 1 秒内进入 UI。
- WebSocket 重连后 `conversation.sync` 必须恢复当前 phase 和工具清单。

### E3. 不展示隐藏推理

UI 可以展示：

- 当前阶段
- 工具名称和状态
- 已用时间
- 读取的来源
- fallback/circuit 状态
- 最终证据和 token usage

UI 不应声称展示模型完整“思考内容”，也不应保存或呈现隐藏 chain-of-thought。

### E4. 测试

- 扩展 `conversation-websocket.test.ts` 覆盖 accepted、wait heartbeat、tool、fallback、finalization。
- 扩展 Studio timeline/model 测试覆盖 phase 更新与重连同步。
- Desktop E2E 验证用户不用打开 Technical details 就能看到当前阶段。

## 五、性能验收指标

指标必须区分平台可控部分和第三方 Provider 部分。

### Mock Provider 的确定性门槛

- `现在几点`：projected tool count = 1。
- `今天广州天气如何`：projected tool count <= 2。
- 简单查询首轮 estimated input 相比原来的约 12k 至少下降 50%。
- Weather 最多 2 个 Provider round，最多 3 个工具调用。
- Lightweight finalization 的 tool count = 0。
- Control Plane 本地 orchestration overhead 每轮 < 1 秒。
- UI accepted 状态 < 1 秒，heartbeat 间隔 <= 5 秒。
- Read-only fallback 不重复执行工具。

### 真实 Provider E2E 的观察指标

- Provider TTFT 分轮记录。
- Primary/fallback route 和实际模型记录准确。
- 有备用 Route 时，简单查询不能静默等待满 90 秒。
- 一个瞬态首包超时不应要求用户手动点击继续，前提是存在合规 fallback。
- 没有 fallback 时，任务应暂停且 checkpoint 可恢复，不丢失工具证据。
- 第三方接口本身慢不能算 Control Plane 单元测试失败，但必须被 telemetry 明确归因。

不要把“必须比 Codex 的总 token 更低”作为验收条件。Codex 对比 Turn 使用了大量缓存上下文，两边模型、宿主和计量口径不同。正确目标是：My Mate 的简单任务不携带无关能力，并且等待过程可见、可 fallback、可恢复。

## 六、回归矩阵

| 场景 | 必须验证 |
|---|---|
| 时间查询 | 仅 Clock tool；不进入 DAG；快速完成 |
| 天气查询 | 仅 Web tools；Search/Fetch 有界；轻量整理 |
| 普通网页研究 | 可多来源，但受 Web budget 控制 |
| 文件只读 | 不获得写工具 |
| 编码修改 | 仍有 Apply/Command；不会被误投影成只读 |
| Skill 激活 | Projection 与 Skill allowed tools 取交集 |
| Memory disabled | 不出现 Memory tools |
| Explicit DAG | Projection 不删 Agent/DAG tools |
| 长任务 | 原 checkpoint、预算、Reviewer、fallback 语义保持 |
| 401/403 | fail closed，不 fallback |
| 429/5xx/timeout | 满足安全条件时 fallback |
| Read-only 工具后超时 | 复用证据 fallback，不重跑工具 |
| Write 工具后超时 | 暂停保存，不静默换模型 |
| WebSocket 重连 | phase/tool progress 恢复 |
| 无备用 Provider | 明确暂停和可恢复，不无限 loading |

## 七、建议文件所有权和提交拆分

### 冲突热点

- `services/control-plane/src/conversation-provider.ts`
- `services/control-plane/src/app.ts`
- `apps/studio/src/app.js`

这三个文件不要由多个 Agent 同时修改。特别是 `conversation-provider.ts` 应给一个 Agent 完整所有权，按 A -> C -> D 串行完成。

### 可并行的文件包

1. Projection Agent
   - 新建 `conversation-capability-projection.ts`
   - 新建纯函数测试
   - 不直接修改 `conversation-provider.ts`

2. Provider Loop Agent
   - 独占 `conversation-provider.ts`
   - Tool reserve、per-round projection 接入、lightweight finalization、read-only fallback

3. UI Agent
   - `conversation-websocket.ts`
   - Studio timeline/model/UI 测试
   - 先验证现有事件链，只修真实断点

最后由一个集成 Agent 修改 `app.ts` 接入 projection，并解决冲突。

### 建议提交

1. `fix(conversation): account only projected tool schemas`
2. `feat(conversation): project direct tasks to minimal capabilities`
3. `feat(conversation): finalize simple read-only lookups with bounded context`
4. `fix(provider): allow safe fallback after persisted read-only evidence`
5. `fix(studio): keep conversation phase and fallback progress visible`
6. `test(e2e): cover simple lookup latency and recovery`

不要把这组优化与未完成的 DAG policy、Agent Editor UI 或无关格式化混入同一个提交。

## 八、禁止改动区

除非失败测试证明它本身错误，否则不要削弱或删除：

1. Provider 首字节 timeout + body chunk replay。
2. `throwIfProviderStreamError`。
3. malformed SSE frame 容错与计数。
4. 401/403 fail-closed。
5. Selected model / response model mismatch 检查。
6. Provider circuit breaker 和 half-open fence。
7. 手动 recovery probe。
8. Checkpoint resume lineage。
9. 长任务暂停时不消耗 active wall-clock budget。
10. Agent DAG 跨记录不变量。
11. Planner 结构性输出校验。
12. Web SSRF/private-host 防护。
13. Web Turn duplicate search/fetch cache 和 budget。
14. Skill、Agent、节点级权限“只能收窄”的语义。
15. Memory disabled 时移除 Memory tools 的逻辑。
16. 已产生可见正文后禁止自动换 Provider。
17. Write/external side-effect 后禁止自动 fallback。
18. Conversation WebSocket 现有事件和重连 sync 协议。

## 九、执行命令

优先跑聚焦测试，再跑全量：

```powershell
cd C:\project\my-mate\services\control-plane
npm run check
node --import tsx --test --test-force-exit --test-concurrency=1 test/conversation-provider.test.ts
node --import tsx --test --test-force-exit --test-concurrency=1 test/conversation-websocket.test.ts
node --import tsx --test --test-force-exit --test-concurrency=1 test/web-capabilities.test.ts
npm test

cd C:\project\my-mate\apps\studio
npm run check
npm test

cd C:\project\my-mate
npm run check
npm test
```

再运行 Desktop E2E 和新增的 simple-query latency E2E。真实 Provider 测试使用已经配置且 verified 的 Connection，不得把 Key 写入脚本、日志或文档。

## 十、Definition of Done

- Tool reserve、active context、Provider payload 使用同一个实际工具集合。
- 高置信度简单任务只暴露最小能力集合。
- 模糊、复杂、编码和 DAG 请求不会被错误降级。
- 天气查询不会再默认携带近乎全量 45 个工具。
- 简单 Web 查询最多两轮 Provider 整理路径，并有明确工具预算。
- Finalization 不携带工具 schema 和无关 Agent/DAG/Skill 上下文。
- 已持久化只读工具证据后的 Provider 超时可以安全 fallback，且工具不重复执行。
- 副作用之后仍 fail closed / pause-and-resume。
- 用户在 1 秒内看到任务已接收，等待期间最多 5 秒得到一次进度更新。
- UI 展示阶段、工具和 fallback，不声称展示隐藏思维链。
- 聚焦测试、Control Plane 全量、Studio 全量、根级 check/test 和 Desktop E2E 全部通过。
- 至少保存一份脱敏的真实天气/当前事实查询 E2E evidence，包含每轮 TTFT、tool count、input/cache tokens、fallback 与最终耗时。
- 所有提交可单独审查，工作区中的无关改动未被覆盖或误提交。

## 十一、执行 Agent 最终应汇报

最终回复不要只说“已优化”。必须给出：

1. 修改的能力投影规则。
2. 修改前后天气 fixture 的工具数量和每轮 token。
3. Provider TTFT、工具耗时和 Control Plane overhead 的分解。
4. 是否触发 fallback、使用了哪个实际模型。
5. Read-only evidence 是否被复用、工具是否重复执行。
6. UI 首次可见进度时间和 heartbeat 间隔。
7. 运行的测试命令与通过数量。
8. 尚未解决或依赖第三方 Provider 的风险。

