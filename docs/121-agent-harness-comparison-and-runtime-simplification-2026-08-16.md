# Agent Harness 对比与 My Mate Runtime 减法决策

日期：2026-08-16\
状态：Architecture decision baseline\
用途：确定 My Mate 下一轮优化方向，防止继续通过增加运行时、协议对象或 Studio 控件解决问题。

## 1. 范围与上游结论

本文比较以下公开项目在 2026-08-16 可见的当前实现与官方仓库说明：

- [LangGraph](https://github.com/langchain-ai/langgraph)
- [OpenAI Agents SDK](https://github.com/openai/openai-agents-python)
- [AutoGen](https://github.com/microsoft/autogen)
- [CrewAI](https://github.com/crewAIInc/crewAI)
- [Mastra](https://github.com/mastra-ai/mastra)
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [Hermes Agent](https://github.com/NousResearch/hermes-agent)
- [n8n](https://github.com/n8n-io/n8n)

本轮不是重新设计执行策略，也不重新讨论 Memory。相关结论分别由以下文档继续负责：

- [118 Execution Strategy Review](./118-execution-strategy-auto-delegation-dag-review-2026-08-13.md)
- [119 Execution Strategy Closure](./119-execution-strategy-closure-2026-08-13.md)
- [120 Memory Architecture Comparison](./120-memory-architecture-comparison-hermes-qm-deepseek-2026-08-14.md)
- [大型 DAG Session 渐进加载与生命周期回归](./evidence/large-session-progressive-loading-20260815/README.md)

## 2. 执行结论

My Mate 当前缺少的不是另一套更强的 DAG 引擎，而是已经实现能力的收敛、分层和稳定投影。

目标产品结构应固定为：

**Conversation 主入口 + 一套持久 Workflow Runtime + 可插拔 Capability Provider**

因此作出以下决定：

1. AgentDag 和 Native Agent Runtime 保持唯一执行真相，不引入 LangGraph、Mastra 或其他第二调度器。
2. 用户只理解 Direct 和 Workflow 两类结果；Auto、temporary delegation、Manager/Worker 和 Proposal compilation 属于内部策略或运行事实。
3. 每次触发持久 DAG 形成一个独立 Workflow Run，并在 Task Activity 中保留一项摘要。
4. Retry、Reviewer rework、checkpoint resume 和进程恢复必须归入原 Workflow Run 和原逻辑节点生命周期。
5. Session、DAG、AgentRun、工具和 Workspace 事件继续各自持久化，但 Studio 不再自行拼装多个事实源；由后端提供唯一 Activity 投影。
6. Plugin Host 扩展能力，不拥有第二套 Agent 生命周期、第二套权限或第二套持久状态机。
7. 新安装的事件热路径最终默认使用 SQLite；file-json 保留为兼容、调试、导出和恢复格式。

## 3. My Mate 当前基线

### 3.1 已形成的差异化能力

My Mate 已经拥有多数轻量 Harness 不同时具备的闭环：

- 持久 AgentDag、不可变 AgentBindingSnapshot 和版本化 Proposal。
- Human Gate、Reviewer、结构化 verdict 和受控 rework。
- AgentDag lease、checkpoint、retry budget、timeout 和启动恢复。
- Desktop Workspace Binding、沙盒执行、可视 Change Set 和冲突安全 Apply。
- Provider-neutral Native Agent Runtime、工具权限、Skills、MCP 和隔离 Worker。
- 大型 Session 的最近消息、Timeline、Agent inspection 和 Outputs 渐进加载。
- Scorecard、Evaluation、Trace、Replay、审计和治理。

这些能力构成 My Mate 的产品壁垒，不应在减法治理中删除。

### 3.2 已暴露的复杂度风险

2026-08-16 的本地代码基线显示：

| 热点 | 当前规模 |
| --- | ---: |
| Control Plane app.ts | 约 24,944 行 |
| Control Plane app.ts 路由 | 298 个 |
| Studio app.js | 约 27,016 行 |
| Studio app.js 顶层函数 | 879 个 |
| Studio styles.css | 约 21,871 行 |
| 独立 Event Store | 至少 5 套 |
| 默认 JSON Storage Backend | file-json |

主要风险不是总代码量本身，而是：

- 路由、领域决策、投影、恢复和兼容逻辑集中在同一入口文件。
- Studio 同时承担 Conversation、编排器、工作台、治理台和观测台。
- 同一个用户任务存在 MissionSpec、ExecutionShapeDecision、Proposal、Definition、AgentDag、AgentRun、Checkpoint、Change Set 等多层内部对象。
- 多个事件源在前端再次合并，容易造成重复卡片、状态倒退和大 Session 慢加载。
- file-json 在事件数量增长后容易退化为目录扫描和全记录解析。
- Compatibility surface 长期存在会让每次修复同时维护新旧两条执行链。

## 4. 框架对比

| 框架 | 核心抽象 | 持久工作流 | Multi-Agent 方式 | My Mate 应借鉴 | 不应照搬 |
| --- | --- | --- | --- | --- | --- |
| LangGraph | 显式状态图和 checkpoint | 强 | 节点、子图、并行和 interrupt | 精确状态恢复、interrupt、状态转移可验证 | 引入第二套 Graph Runtime |
| OpenAI Agents SDK | Agent、tool、handoff、guardrail、trace | 需要应用自行编排 | Agent-as-tool 或 handoff | 两种简单的用户认知、轻量默认路径 | 把 SDK loop 当生产控制面 |
| AutoGen | Event-driven Core、AgentChat、Extensions | 团队可保存状态，应用负责产品闭环 | team、group chat、swarm | Core、高层 API、Extension 分层 | 无边界的 Agent 对话协商 |
| CrewAI | Crew 与 Flow | Flow 提供显式控制 | role/task/crew | 明确区分自治协作和确定性流程 | 继续增加同义业务对象 |
| Mastra | TypeScript Agent 与 graph workflow | 支持存储和 suspend/resume | Agent step 或 workflow branch | 简洁的 then、parallel、branch 心智 | 再造一个并行 Workflow API |
| DeepSeek Harness | Session event log、Turn、Plugin、Capability seam | Session 强，核心不是 DAG | 可选 Subagent provider 和 background job | 不可变 Session truth、fail-loud capability、provider seam | Everything-is-plugin 覆盖治理核心 |
| Hermes Agent | Conversation、Skills、Memory、Subagent | 以 Session 和后台任务为主 | 隔离 spawn、并行委派 | 简单对话入口、后台工作不暴露拓扑 | 用隐式委派替代受控 Workflow |
| n8n | 可视确定性工作流和 integration node | 强 | AI node、sub-workflow 和队列执行 | Workflow Run 历史、错误流、节点重跑体验 | 追求集成数量或把每个动作节点化 |

## 5. 逐项判断

### 5.1 LangGraph：借鉴恢复语义，不借运行时

LangGraph 的优势是图状态、checkpoint 和 interrupt 是同一组原语。My Mate 已经拥有 AgentDag、AgentResult、Gate、lease 和 checkpoint；替换或嵌入 LangGraph只会产生两套节点状态和恢复语义。

应借鉴的是：

- 每个状态转移都有显式前置条件和终态。
- 恢复从持久状态继续，不依赖前端或进程内 Promise。
- 子图和重试拥有稳定父级身份。

### 5.2 OpenAI Agents SDK：借鉴两种委派认知

[官方 SDK 的 orchestration 文档](https://github.com/openai/openai-agents-python/blob/main/docs/multi_agent.md) 把常用多 Agent 方式收敛为：

- Agent as tool：Main Agent 保持最终回答权，专家完成有界子任务。
- Handoff：把当前对话控制权转交给专家。

My Mate 的 temporary delegation 对用户应表现为第一种；持久 Workflow 则是独立的受控执行记录。用户不需要理解 Planner、Dispatcher、Provisioner 或 AgentDag compiler。

### 5.3 AutoGen：借鉴分层，不借自由群聊

AutoGen 把 event-driven Core、较易使用的 AgentChat 和 Extensions 分开。My Mate 应采用同样的代码边界：

- Runtime Core 只负责状态、调度、事件和恢复。
- Product API 负责 Task、Workflow Run 和 Next Action。
- Capability Provider 负责模型、工具、Workspace、Subagent 和外部系统。

自由 Group Chat 不适合作为 My Mate 的默认执行模型，因为预算、完成条件和责任归属难以稳定收口。

### 5.4 CrewAI 与 Mastra：明确自治和流程的分界

两者都把开放式 Agent 和显式 Flow/Workflow 分开。My Mate 已经有对应能力，但产品表面仍暴露过多内部路径。

产品层应固定为：

- Direct：Main Agent 直接完成，可在内部临时委派。
- Workflow：持久、可审阅、可恢复、可追踪的多步骤执行。

Auto 只是为每个新 Turn 选择两者之一，不是第三种用户需要管理的运行时。

### 5.5 DeepSeek Harness：借鉴 Session Truth 和 Provider Seam

[DeepSeek Harness 架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md) 把 SessionEvent log 作为模型上下文、回放和 UI 的共同来源。它的 Subagent 是可选 capability，支持不同 provider，而不是嵌入核心 Agent loop。

My Mate 应借鉴：

- 持久事件是事实，UI 和模型上下文都是投影。
- Capability descriptor 在执行前 fail loud，不接受后静默降级。
- Subagent provider 统一暴露 start、followup、interrupt、list 和 capabilities。
- Background job 只有一个终态，停止和资源释放是生命周期的一部分。

My Mate 不应采用无特权核心的完整插件模型。权限、审计、Workspace Apply、Gate 和持久 DAG 必须继续由 Native Runtime 控制。

### 5.6 Hermes：借鉴 Conversation-first，不借隐式闭环

Hermes 的主要优势是用户一直停留在 Conversation，Subagent、Skills 和 Memory 在后台发挥作用。My Mate 应继续减少默认界面的 DAG 技术细节。

但是对于需要评审、交付文件、Human Gate 或长期恢复的任务，隐式 Subagent delegation 不足以替代 Workflow Run。

### 5.7 n8n：借鉴 Run History，不做集成平台复制

n8n 的产品优势不是 Agent 智能，而是用户可以理解每次 Workflow execution 的独立记录、节点结果和错误路径。

My Mate 应借鉴：

- 每次 Workflow 触发生成独立 Run。
- 正在执行的 Run 优先，历史 Run 按时间保留。
- 重试和 rework 进入同一 Run 详情。
- 默认列表显示结果和下一动作，节点日志按需加载。

My Mate 不应追求 n8n 的 integration 数量。外部能力优先通过 MCP、Skill 和 Plugin Host 接入。

## 6. 目标架构决策

### ADR-AH-01：唯一 Native Runtime

AgentDagRunner 是持久 Workflow 的唯一调度器。任何 Provider、SDK、Harness 或 Plugin 都只能作为能力实现，不得拥有平行 DAG 状态。

### ADR-AH-02：两类用户执行结果

产品语言只保留 Direct 和 Workflow。execution preference 与 turn execution shape 继续分开，但内部 shape 不扩张为新的一级设置。

### ADR-AH-03：Workflow Run 是 Task Activity 的一级对象

每次从 Proposal Start 到最终终态定义一个 Workflow Run。一个 Session 可以拥有多个历史 Workflow Run；当前活动 Run 排在第一位。

### ADR-AH-04：唯一 Activity 投影

后端把 Session、DAG、AgentRun、Gate、Reviewer、Checkpoint、Workspace 和 Artifact 事实投影成有序 TaskActivityEvent。Studio 只消费该投影，不再自行决定终态或合并生命周期身份。

### ADR-AH-05：Retry 是 Attempt，不是新节点

逻辑节点身份由 Workflow Run 和 definition node 确定；每次执行是 Attempt。Attempt 可重试，但不能增加 Task Activity 中的逻辑节点数量。

### ADR-AH-06：插件扩展能力，不扩展权威

Provider 和 Plugin 可以扩展模型、工具、Subagent、MCP、Storage adapter 和 renderer。权限、预算、Gate、审计和最终 Apply 继续由 Native Runtime 决定。

### ADR-AH-07：SQLite 成为事件热路径目标默认

新安装最终使用 SQLite；file-json 可迁移、可导出、可恢复，但不继续承担大规模事件查询的默认生产路径。

### ADR-AH-08：Compatibility 必须有退出条件

每条 legacy read、fallback runner 和旧字段必须具备 telemetry、零使用观察窗、迁移方案和删除版本，不能无限期共存。

## 7. 明确不做

- 不接入第二套 DAG 或 Agent Runtime。
- 不增加任意循环、无界 feedback loop 或自由 Group Chat 作为默认流程。
- 不增加新的 Task Settings 一级概念。
- 不重新引入面向用户的 DAG Contract 编辑器。
- 不让前端根据多个 Store 推断真实终态。
- 不把每次 tool call、retry 或 progress event 展开成新的 Activity 节点。
- 不在生命周期和存储热路径稳定前扩张集成市场。

## 8. 后续执行入口

本文只负责架构判断。所有实现状态、依赖、验收指标和更新记录统一在：

[122 Agent Runtime Simplification and Optimization Tracking Plan](./122-agent-runtime-simplification-and-optimization-tracking-plan-2026-08-16.md)

如果实现与本文决策冲突，必须先在 122 的 Decision Log 中记录原因，再修改本文的 ADR，而不是通过局部兼容逻辑绕过。
