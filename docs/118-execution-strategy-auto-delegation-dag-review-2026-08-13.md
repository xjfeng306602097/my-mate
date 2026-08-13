# Execution Strategy / Auto Delegation / DAG Workflow Review

生成日期: 2026-08-13  
用途: 交给其他 Agent 做事实复核、架构 Review 和后续实现评审  
本地基线: `HEAD = dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`  
工作区状态: 约 378 项未提交变化

---

## 0. Reviewer 先读

1. 不要按本文档中的行号直接跳转。当前工作区变化很大，行号会漂移。优先用函数、类型、路由和测试名称作为 `rg` 锚点。
2. 本文档是调研和审计结论，不代表后端缺陷已经修复。当前只完成了 Studio 对“用户偏好”和“本轮路径”的显示分离；后端临时 delegation 和 Single 硬边界仍有缺口。
3. 不要为了让测试变绿而削弱 Single agent。用户定义的是服务端硬约束，不是提示词偏好。
4. 不要移除 DAG Proposal、人工确认、Reviewer、checkpoint 或可视执行图。它们是 My Mate 的核心差异化。
5. 同一用户 Turn 的恢复必须稳定。新用户消息可以重新选择执行形态；同一 Turn 的 retry、automatic resume 和 checkpoint lineage 不应重新路由。

Reviewer 必须回答:

- GAP-1 至 GAP-4 是否都能从当前代码复现或证明？
- 推荐状态模型能否同时保证硬约束、低延迟和完整 DAG 能力？
- Auto 的 temporary delegation 应复用现有 `delegate_task/delegate_batch`，还是需要新协议？
- 管理 API 的 Single guard 应落在哪个共享边界？
- 普通 direct Turn 完成后，执行策略是否应允许用户为下一条请求重新选择？

---

## 1. 结论摘要

用户期望的语义是合理的:

| 用户设置 | 持久语义 | 每条新请求 | 临时委派 | DAG Proposal |
|---|---|---|---|---|
| `Main Agent only`（当前 UI 为 `Single agent`） | 后续请求全部限制在主 Agent | 不自动升级 | 否 | 否 |
| `Auto` | 保持 Auto，不被某一轮结果覆盖 | 每轮选择最小路径 | 是 | 是，但先展示 Proposal 并等待确认 |
| `Workflow: <id>` | 固定已发布 Workflow | 按模板生成 Proposal | 由模板定义决定 | 是，仍需确认 |

本轮实际路径是另一组只读事实:

```text
Main Agent
Delegated · N agents
Workflow proposal · Awaiting approval
Workflow running · completed/total
```

当前实现只部分兼容:

- 用户偏好独立持久化：正确。
- 每条新消息重新判断：正确。
- 同一 Turn checkpoint 复用 route profile：正确。
- Single 对模型工具做隐藏和执行时拒绝：正确但不完整。
- Single 在自动路由层拥有最高优先级：不正确。
- Auto 可在 Direct / Delegated / Durable DAG 间动态选择：不正确，Delegated 当前不可达。
- Single 覆盖所有 Proposal 管理 API：不正确。
- 普通 direct Turn 后可以切换下一轮策略：当前可能被过度锁定。

---

## 2. 目标产品模型

### 2.1 两层状态必须分开

用户控制的执行策略:

```text
execution_preference = auto | main_agent_only | workflow:<template_id>
```

当前 wire/storage 可继续兼容 `task_execution_route.mode = auto | direct | template`，其中 `direct` 对外解释为 `main_agent_only`。

每个用户 Turn 的实际执行形态:

```text
turn_execution_shape = direct | delegated | durable_dag
```

这层是系统决策和运行事实，不是用户偏好。

### 2.2 状态转换

```text
Main Agent only -> every new Turn direct -> retry/resume reuse direct
Auto -> direct OR delegated OR durable_dag per new user Turn
Workflow -> selected published Workflow -> Proposal -> user confirm -> run
```

同一 Turn 恢复固定原 shape；下一条用户消息才重新判断。

### 2.3 Single 的边界

`Main Agent only` 是能力边界，不是成功保证。请求无法由主 Agent满足时，系统应明确阻塞或说明只能串行处理，不能静默切回 Auto、创建子 Agent 或创建 DAG。

---

## 3. 当前实现中已经正确的部分

### CORRECT-1 用户偏好独立持久化

锚点: `getTaskExecutionRoutePreference`、`setTaskExecutionRoutePreference`、`metadata.task_execution_route`、`PUT /api/sessions/:sessionId/execution-route`。

文件: `services/control-plane/src/task-execution-route.ts`、`services/control-plane/src/app.ts`。

自动 decision 写入 `metadata.orchestration_decision`，不会覆盖用户偏好。

### CORRECT-2 新用户消息重新判断

锚点: `interpretSessionMessage`、`streamSessionConversationTurn`。

正常新消息会重新执行解释和策略判断；输入包含当前 Task goal 与新消息。

### CORRECT-3 同一 Turn 恢复固定 route profile

锚点: `pinnedRouteProfile`、`reusableCheckpointRouteProfile`、`restoreCheckpointCapabilityProjection`、`TaskCheckpointRouteProfile`。

恢复会检查 source user message、route preference `updated_at` 和 Proposal state signature。偏好或 Proposal 变化会使旧 snapshot 失效。不要删除。

### CORRECT-4 Single 已有两层工具保护

锚点: `taskRouteUsesOrchestration`、`filterToolsForTaskRoute`、`assertTaskRouteAllowsOrchestrationTool`、测试 `Single agent route rejects Workflow and delegation tools without creating orchestration state`。

Provider schema 会移除 `workflow_recommend`、`dag_propose`、`delegate_task`、`delegate_batch`；工具分发层也返回 `single_agent_route_enforced`。两层都要保留。

### CORRECT-5 Studio 已区分偏好与本轮路径

锚点: `taskExecutionRoutePreferenceLabel`、`renderTaskExecutionOptions`、`Auto remains the user control value when the current request runs directly`。

主控继续显示 `Auto`，弹层只读显示本轮路径。Studio 全量 `275/275`、专项回归 `48/48`，并用浏览器验证历史会话 `sess_20260812T233839591Z_000_c97l31`。

建议后续把只读文案 `Current request: Single agent` 改为 `Current request: Main Agent`，避免与用户设置混淆。

---

## 4. 已证实的后端缺口

### GAP-1 P0: Single 与自动 DAG 判定互相冲突

锚点: `interpretSessionMessage`、`evaluateOrchestrationPolicy`、`providerDagProposalRequired`、`providerDagResponseContract`、`directDiscoverableToolNames`、`providerAllowedToolNames`。

当前控制流是:

```text
preference=direct
 -> 仍调用 evaluateOrchestrationPolicy
 -> 复杂请求得到 dynamic/requires_dag=true
 -> 强制 Provider 调 dag_propose
 -> direct 又删除 dag_propose/delegate tools
 -> contract 无法满足，Turn 可能 blocked
```

期望: `task_execution_route=direct` 在进入 DAG 判定之前成为最高优先级覆盖；本轮事实为 direct；不构建 DAG context，不注入 Proposal contract。

必须先写失败测试: Single + 明显并行/Reviewer/checkpoint 消息，断言无 DAG contract、无 Proposal、无 AgentDag，并继续主 Agent或明确边界。

### GAP-2 P0: Auto 的 temporary delegation 当前不可达

锚点: `recommendedShape`、`evaluateExecutionShapePolicy`、`evaluateOrchestrationPolicy`、`OrchestrationDecisionMode`、`projectConversationCapabilities`、`STABLE_DIRECT_TOOL_NAMES`。

策略可以推荐 `delegated`，但 `OrchestrationDecisionMode` 只有 `direct | template | dynamic | manual`，最终会把 `delegated` 压成 direct；Direct projection 又移除 `delegate_task/delegate_batch`。

实际结果是 `Auto = Direct 或 Durable DAG`，不是产品文案中的 `Direct 或 Temporary Delegation 或 Durable DAG`。

推荐协议:

- 保留 Durable DAG 的 Proposal decision。
- 增加或贯通 per-Turn `turn_execution_shape`，capability projection 按 shape 判断工具。
- delegated 允许 `delegate_task/delegate_batch/dag_status`，但不要求 `dag_propose`。
- durable_dag 才构建 Proposal context 和 Proposal contract。
- 简单请求继续走本地 fast path，不增加 Provider router 往返。

可选实现:

- 方案 A（推荐）: 不扩散旧 Decision mode，单独贯通 `turn_execution_shape`。
- 方案 B: 扩展 `OrchestrationDecisionMode` 增加 `delegated`，迁移面更大。

必须先写失败测试: Auto 连续三轮覆盖 direct、delegated、durable DAG，并断言 preference 始终为 auto。

### GAP-3 P1: Single 可被管理 API 绕过

锚点: `POST /api/sessions/:sessionId/dag-draft`、Proposal review routes 的 Proposal 创建、`confirmSessionDagProposal`、Proposal compile/start 路径、`resolveAuthorizedAgentDag`。

工具执行层有 Single guard，但 DAG 管理 API 未统一使用它。可能路径:

```text
切换 Single -> 直接调用 dag-draft/dag-proposals -> confirm -> compile/start
```

还必须覆盖: Auto 创建 draft 后切 Single，再 confirm 或启动旧 Proposal。

期望: 建立共享 `assertTaskExecutionRouteAllowsOrchestration(session, action)`，覆盖 draft、create、supersede、confirm、compile、start 和裸 DAG run。读历史允许，写入/确认/执行拒绝；统一返回 `single_agent_route_enforced`，且无持久副作用。

### GAP-4 P1: 普通 direct Turn 完成后可能永久锁死策略

锚点: `taskExecutionRouteLocked`、`settleCompletedDirectConversationTask`、`PUT /api/sessions/:sessionId/execution-route`。

当前 lock 条件包含 Session `completed`。普通 direct 对话完成后可能无法为下一条消息切换策略。

推荐: 活动 Proposal/AgentDag/Run 期间锁定；普通 conversation Turn 完成后允许切换。若产品要一次性不可重开，应明确建模，不要由 route lock 偶然实现。

---

## 5. OpenAI Codex 对照

调研固定提交: `openai/codex@e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7`。

Codex 把 `spawn_agent`、`send_message`、`followup_task`、`wait_agent`、`interrupt_agent`、`list_agents` 做成主 Agent loop 的普通工具；没有发现每个简单请求先调用独立 DAG planner 的通用机制。

源码:

- https://github.com/openai/codex/blob/e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7/codex-rs/core/src/tools/spec_plan.rs#L1124-L1208
- https://github.com/openai/codex/blob/e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7/codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs#L39-L183

Codex 的 `ExplicitRequestOnly` 主要是软指令，协作工具仍可能注册，不能直接照搬成 My Mate 的硬 Single。Codex 把用户设置和实际 Sub Agent 活动分开呈现；它没有 My Mate 式通用 DAG Proposal -> 人审 -> 编译执行协议。

更多证据:

- https://github.com/openai/codex/blob/e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7/codex-rs/core/src/session/multi_agents.rs#L39-L67
- https://github.com/openai/codex/blob/e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L346-L374
- https://github.com/openai/codex/blob/e766f7598993ce37cf61b9c26c80cc2ba3a4f2d7/codex-rs/tui/src/chatwidget/plan_implementation.rs#L9-L113

---

## 6. Hermes Agent 对照

调研固定提交: `NousResearch/hermes-agent@b088535c7811fb4a5a0ba68c924c04df30e52620`。

Hermes 默认是一个主 Agent tool loop，`delegate_task` 支持单任务和 batch 并行；child 使用独立上下文，父 Agent接收摘要。核心工具稳定暴露，MCP/插件通过 `tool_search/tool_describe/tool_call` 渐进披露；没有普通聊天默认的 DAG Proposal 审批。

源码:

- https://github.com/NousResearch/hermes-agent/blob/b088535c7811fb4a5a0ba68c924c04df30e52620/run_agent.py#L3-L20
- https://github.com/NousResearch/hermes-agent/blob/b088535c7811fb4a5a0ba68c924c04df30e52620/toolsets.py#L31-L92
- https://github.com/NousResearch/hermes-agent/blob/b088535c7811fb4a5a0ba68c924c04df30e52620/tools/delegate_tool.py#L3-L17
- https://github.com/NousResearch/hermes-agent/blob/b088535c7811fb4a5a0ba68c924c04df30e52620/tools/tool_search.py#L1-L35

My Mate 可借鉴“稳定核心能力 + 主 loop 内按需 delegation”，但应保留自己独有的 Proposal、人审、Reviewer、checkpoint、可视 DAG。

---

## 7. 推荐产品语言

主控建议叫“执行策略”，选项:

**Auto（推荐）**

> 每条请求自动选择主 Agent、临时协作或工作流。工作流启动前会先展示方案供你确认。

**Main Agent only**

> 始终由主 Agent处理。不委派 Agent，也不创建工作流。

**Workflow: <name>**

> 使用此已发布工作流创建可审阅方案；确认前不会执行。

本轮状态单独显示:

```text
This request: Main Agent
This request: Delegated · 3 agents
Workflow proposal · Awaiting approval
Workflow running · 4/7
```

DAG 只在产生 Proposal 或执行图时显示；临时 delegation 显示轻量 Agent activity timeline。

---

## 8. 修复顺序

### Batch A: 先写失败测试

1. Single + DAG 信号仍稳定 Direct。
2. Auto 跨三轮覆盖 Direct / Delegated / Durable DAG。
3. Single 下所有 DAG 管理 API 拒绝。
4. Direct Turn 后可切换下一轮策略。

### Batch B: Single 最高优先级覆盖

在统一 route resolution 或 `interpretSessionMessage` 之前应用 preference override:

- direct -> selected shape direct；
- template -> selected shape durable DAG + fixed template；
- auto -> policy result。

确保 Single 不构建 `providerDagProposalRequired`。

### Batch C: 接通 Auto temporary delegation

贯通 `turn_execution_shape`、capability projection、checkpoint profile 和 provider evidence。delegated 允许委派但不强制 Proposal；durable_dag 才走 Proposal contract。

### Batch D: 封闭 API 绕过

所有写入/确认/执行入口复用共享 guard，不要在 Express route 中零散复制判断。

### Batch E: 修 route lock 生命周期

只锁定活动 Proposal/Run 所需窗口；普通对话结束后允许用户设置下一轮策略。

### Batch F: UI 事实分层

`Single agent` -> `Main Agent only`；`Current request: Single agent` -> `Current request: Main Agent`；delegation 显示 Agent 数量；DAG 继续显示图、依赖、Reviewer、Human Gate、产物和 checkpoint。

---

## 9. 必须回归的矩阵

| ID | Preference | 请求 | 期望 shape | 关键断言 |
|---|---|---|---|---|
| R1 | Main Agent only | 查询时间 | direct | 无编排工具、无 Proposal |
| R2 | Main Agent only | 要求 3 Agent 并行评审 | direct/blocked | 不委派、不 Proposal，明确边界 |
| R3 | Main Agent only | `delegate_task` | reject | `single_agent_route_enforced` |
| R4 | Main Agent only | `/dag-draft` | reject | 无持久副作用 |
| R5 | Main Agent only | 确认历史 Proposal | reject | 不 compile、不 start |
| R6 | Auto | 时间/天气 | direct | 无额外 DAG Provider round |
| R7 | Auto | 两个独立视角调研 | delegated | 有 child handles，无 Proposal gate |
| R8 | Auto | 研究 -> join -> 3 Reviewer | durable_dag | review-ready Proposal，未自动确认 |
| R9 | Auto | 用户确认 R8 | durable_dag | compile/start 后图可视运行 |
| R10 | Auto | Direct 后下一条 Delegated | delegated | preference 始终 auto |
| R11 | Auto | checkpoint resume | 原 shape | route profile 稳定 |
| R12 | Auto | 新用户消息 | 重新判断 | 不复用上一 Turn shape |
| R13 | Workflow | 任意请求 | template | 不静默替换模板 |
| R14 | 任意 | active DAG 中切模式 | locked | 不改变运行路线 |
| R15 | 任意 | 普通 direct 完成后切模式 | allow | 只影响下一 Turn |

建议命令:

```powershell
npm --prefix services/control-plane run check
npm --prefix services/control-plane test
npm --prefix apps/studio run check
npm --prefix apps/desktop run check
npm run check
npm test
```

之后做 Desktop E2E: Auto 简单请求、Auto 临时 delegation、并行调研 -> join -> 3 Reviewer -> 最终报告、Proposal 人审、一次中断恢复。

---

## 10. 禁止破坏的设计

| 设计 | 原因 |
|---|---|
| `task_execution_route` 与自动 decision 分离 | 一轮结果不能覆盖用户偏好 |
| checkpoint route profile | 恢复不能发生执行形态漂移 |
| preference timestamp / Proposal signature 校验 | 防止复用陈旧快照 |
| schema 过滤 + 执行 guard | 防止模型和内部 API 绕过 |
| Proposal 人工确认、compile 后再 run | 持久编排必须可控可审计 |
| DAG 图、Reviewer、Human Gate、产物和 checkpoint | My Mate 的核心差异化 |
| Direct fast paths | 简单请求不能承担 DAG 或额外 Provider 路由 |
| 稳定核心工具 + 长尾渐进披露 | 降低输入成本但保留真实工具能力 |

禁止通过删除 guard、静默切回 Auto、把所有 delegation 升级成 Proposal、每轮增加 LLM router、删除 Proposal 确认或只依赖 UI 禁用来修复。

---

## 11. Reviewer 交付格式

1. Findings first，按 P0/P1/P2 排序，每条提供文件和符号锚点。
2. 对 GAP-1 至 GAP-4 返回 `confirmed / disproved / needs reproduction`。
3. 明确选择 temporary delegation 的协议方案 A 或 B，并说明迁移成本。
4. 指出遗漏的编排写入口和绕过路径。
5. 列出必须先补的失败测试，不要只给实现建议。
6. 单独列出影响 DAG 长任务、checkpoint 和 Proposal 审批的回归风险。
7. 最后给实施批次和预估改动文件。

如果事实判断有误，请直接指出并附源码证据。不要为了服从本文档而修改已正确生效的边界。

---

## 12. 最终验收定义

只有同时满足以下条件，才能宣称执行策略闭环:

- Main Agent only 在路由、tool schema、tool execution、Proposal API、confirm、compile、start 全部硬性生效。
- Auto 的 Direct、temporary Delegation、Durable DAG 三态都真实可达。
- Auto 的一轮 Direct 不改变用户偏好；同一 Turn 恢复稳定，下一 Turn 重新判断。
- 简单请求不增加独立 Provider 路由往返。
- Temporary delegation 不强制经过 Proposal。
- Durable DAG 必须先展示 Proposal 并等待用户确认。
- Studio 分开显示用户策略和本轮实际路径。
- DAG Proposal、依赖图、Reviewer、Human Gate、checkpoint 和最终产物链路保持可见可审计。
- 根级 check/test、Control Plane、Studio、Desktop 和真实长任务 E2E 全部通过。
