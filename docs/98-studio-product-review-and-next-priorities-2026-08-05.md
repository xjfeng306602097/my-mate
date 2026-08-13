# Studio 产品评审与下一阶段优先级

日期：2026-08-05  
范围：My Mate Studio 的任务主循环、Auto DAG、Agent 可观测、Workspace 交付、Workflow Builder 和 Advanced 管理面。

## 1. 结论

AgentDag 的通用控制流已经完成技术收口，但 Studio 的普通用户长任务体验尚未收口。

当前产品已经能完成 Proposal、显式 Edge、Human Gate、重启恢复、自动续跑、分支跳过和终态归约，但用户仍不能稳定回答四个基本问题：

1. 现在在做什么？`3/5`
2. 谁在做？`4/5`
3. 下一步是什么？`2/5`
4. 我现在应该做什么？`2/5`

因此下一阶段不应继续增加新的高级面板，而应先把已有运行时能力压缩成一个可信、连续、可操作的任务主循环。

### 1.1 已落地的产品减法

本轮已把普通任务入口收敛为“目标输入 + Start conversation + Task options”：

- 默认使用 Auto 路由，不再在首屏要求用户选择 Direct、Workflow 或 DAG。
- 默认沿用 Agent 的模型；只有用户明确需要覆盖时，才在 Task options 中选择 Connection / Model。
- 新 Agent 使用 `inherit`，不增加跨 Provider 模型评分、推荐或自动选优系统。
- 新 Task 和旧 Mission 空态都只保留一个主启动动作，不再并列显示 Generate DAG / Plan Task。
- Proposal 自动分配成功时只显示负责 Agent 摘要；只有缺失、不可用或能力阻塞时才要求人工选择。
- 重新生成计划、修改 Agent 和技术字段均降级到按需展开；Approve & start 保持唯一主决策。

保留人工介入的边界不变：权限、破坏性操作、Human Gate、能力缺口、预算或成本越界、失败修复、交付应用，以及用户明确提出的 Workflow / Agent / Model 覆盖。诊断数据和高级配置采用渐进披露，不从系统能力中删除。

## 2. 评审方法

本轮由三个独立 Agent 和主 Orchestrator 组成评审组：

- Product Manager / black-box Tester：真实操作 Electron Desktop，验证用户任务漏斗。
- Frontend / User Advocate：审计 Studio 信息架构、局部刷新、交互入口和现有 DOM 测试。
- Backend Architect：审计 DAG、Turn Lease、事件恢复、Supervisor、runtime facts 和副作用幂等边界。
- 主 Orchestrator：统一证据、去重问题、主持投票和确定优先级。

评分使用 `1-5`，其中用户影响、频率、理解风险、架构风险和证据强度越高越严重；实现成本越高越昂贵。

真实 Desktop 覆盖了首屏、Workspace/Task 列表、已完成 Auto DAG、Conversation、Run book、Task activity 和 Agent Work。由于 Computer Use 检测到用户输入，本轮随后停止了桌面输入；实时新建任务、真实 Provider、Gate 批准、Change Set Apply、归档和 Provider 设置未被冒充为本轮已验收。

## 3. 当前完成度

| 能力 | 状态 | 评审判断 |
| --- | --- | --- |
| AgentDag 通用 entry/outcome/Edge/blocked/Human Gate/End | 已收口 | R5/R6 和 clean verification 已有证据，不重做 |
| Human Gate 等待、Desktop 重启恢复、批准后自动续跑 | 已收口 | 技术闭环成立，产品操作入口仍需改进 |
| Conversation turn 分组、工具折叠、展开状态保持 | 候选完成 | Studio check 通过，但真实 Agent Conversation 内容仍不完整 |
| Task activity、Run book、Agent drawer 四个 tab | 候选完成 | 功能存在，但入口深、信息重复、协议数据泄漏 |
| Auto DAG 显式拓扑、Supervisor、Provider 错误优先级 | 候选完成 | 聚焦测试通过，缺 clean candidate 和当前 Desktop 验收 |
| Canonical `runtime_facts` | 后端候选 | 只在最终聚合成功后生成，Studio 尚未消费 |
| Workspace Change Set apply 幂等 | 后端候选 | Desktop 未发送稳定 `idempotency_key`，真实链路未闭环 |
| Static Preview | 历史通过 | TW-01 至 TW-04 有旧基线证据，当前候选仍需复验 |
| Workflow Builder | 可用但未收口 | 旧 Desktop E2E 证明可编辑；当前工作树未重跑，Loop 语义仍混淆 |
| Agent / Model 默认规则 | 产品规则已定 | 已有 Agent 用默认模型，新 Agent inherit；用户未声明时不做模型选优，待当前 E2E 固化 |
| 普通用户长任务体验 | 未通过 | 状态、下一动作、Agent 过程和结果层级仍不可信 |

自动化事实：当前 `npm --prefix apps/studio run check` 通过；Frontend 额外聚焦测试 `59/59` 通过；Backend 聚焦回归 `97/97` 通过。它们证明候选实现可运行，不能替代当前提交上的完整 Electron E2E。

## 4. 真实任务漏斗问题

### 4.1 入口到任务

新任务已经收敛为 Conversation-first + Auto，但左侧同时堆叠 Workspace、历史测试 Task、Unassigned legacy Task 和多种状态。标题大量截断，用户寻找当前任务成本很高。

首页仍显示模型绑定，并写着 My Mate 会处理 model selection。这与已确定的规则冲突：用户没有明确声明模型时，不应要求用户考虑模型，也不应声称系统会跨 Provider 自动选优。

### 4.2 Proposal 到确认

Proposal 可以确认，但多个入口同屏竞争：顶部 Review plan、中心状态、Conversation 回执、右侧 Proposal 和 Approve & start。七个以上节点塞入窄抽屉后，用户难以理解阶段、关键路径、并行关系、人工决策和 Agent 分工。

### 4.3 确认到执行

运行时事实已经存在，但顶部紧凑 DAG 入口会在局部刷新后消失：完整 render 会渲染入口，`renderTaskWorkspaceSurface` 在 Conversation 可见时会清空 topbar actions。这直接造成“刚才还能看到，刷新后不知道任务是否仍在执行”。

Human Gate 只突出 `Waiting for you` 和 `Inspect step`，Approve、Reject 或 Provide input 不在当前卡片就近呈现。

### 4.4 Agent 执行过程

用户可以进入 Agent Work，但实测需要多次展开和跳转。Agent Conversation 标称有多条内容，实际只看到 Task assigned 和 Agent is preparing；真实工具、命令、中间产出和完成结果分散在 Summary、Activity、Outputs 或父任务 Run book。

Task activity 节点卡直接展示 JSON 结果，小字号且包含内部字段。用户看到的是协议投影，不是 Agent 做了什么。

### 4.5 终态与交付

同一个任务同时显示 `7/7 complete`、`Execution completed`、`Verification needed` 和“quality check 不阻塞交付”。任务是否完成、是否需要用户处理以及下一动作是什么发生冲突。

最终信息又在 Conversation summary、Run book、Task activity、Agent Summary 四处重复；真正的交付物和用户下一动作反而不够突出。

## 5. 委员会投票

`赞成`表示进入下一阶段；`条件`表示需要证据或依赖先完成；`后排`表示合理但不阻塞主循环。

| 候选问题 | Backend | Frontend | User/PM | Tester | 决议 |
| --- | --- | --- | --- | --- | --- |
| 单一 Task 真相 + 固定 Next action | 赞成 | 赞成 | 赞成 | 赞成 | P0 |
| 顶部 Task activity 入口在所有刷新后稳定存在 | 赞成 | 赞成 | 赞成 | 赞成 | P0 |
| Human Gate 在当前卡片内直接操作 | 赞成 | 赞成 | 赞成 | 赞成 | P0 |
| Agent Conversation 展示真实 turn/tool/command/output | 赞成 | 赞成 | 赞成 | 赞成 | P0 |
| Turn Lease fencing 覆盖工具副作用 | 赞成 | 条件 | 条件 | 赞成 | P0 安全门禁 |
| Desktop Change Set apply 接通幂等协议 | 赞成 | 赞成 | 条件 | 赞成 | P0 交付门禁 |
| Auto DAG/Supervisor/runtime facts 形成 clean release baseline | 赞成 | 赞成 | 条件 | 赞成 | P0 发布门禁 |
| 协议翻译、JSON/ID 默认隐藏、结果去重 | 赞成 | 赞成 | 赞成 | 赞成 | P1 |
| Proposal 阶段概览和 Agent 分工 | 条件 | 赞成 | 赞成 | 赞成 | P1 |
| 任务树 Active/Needs me/Completed/Archived 和筛选 | 后排 | 赞成 | 赞成 | 赞成 | P1 |
| 渲染性能测量和局部更新边界 | 条件 | 赞成 | 赞成 | 赞成 | P1 |
| Workflow Builder 当前 Desktop E2E 与 Loop 语义 | 后排 | 赞成 | 条件 | 赞成 | P2 |
| 字号、滚动、键盘、移动端和可访问性 | 后排 | 赞成 | 赞成 | 赞成 | P2 |

## 6. 下一阶段最终范围

### P0：可信任务主循环和发布正确性

#### P0-1 单一 Task 状态投影

- 建立唯一的用户态状态机：Understanding、Plan ready、Waiting for confirmation、Running、Waiting for user、Review results、Completed、Failed。
- 顶部、Conversation、Guide 和列表全部消费同一投影。
- 每个状态最多一个主 CTA；`Completed` 和 `Verification needed` 不得同时作为主状态。

#### P0-2 固定 Activity 和就近干预

- 抽取统一 topbar action builder，完整 render 和局部 render 共用。
- 顶部始终显示紧凑 Activity：当前节点、完成数、running/waiting/failed 数量。
- Human Gate 行直接显示 Approve/Reject/Provide input；详情只承载证据，不承载唯一主动作。
- 新增 workspace.updated、runtime refresh、重连后的入口保持 DOM 回归。

#### P0-3 真实 Agent 工作时间线

- 子 Agent 按 turn 展示任务分配、模型回复、工具/命令、文件变更、中间产出、完成或失败。
- 计数必须等于用户可见项；不能用“Agent is preparing”代替整个过程。
- Conversation 默认展示人话，Activity 承载工具细节，Outputs 承载产物，Technical evidence 才显示协议 JSON。
- Studio 使用 canonical runtime facts，不解析模型叙述来判断 Agent/model/tool/status。

#### P0-4 运行安全和交付幂等

- Turn fence 不能只通过会吞异常的进度回调执行；工具执行前和副作用提交前必须显式校验 fence/abort。
- Desktop 为每次用户 Apply 意图生成稳定 `idempotency_key`，IPC 超时、断连和重试继续复用。
- `idempotency_replayed` 视为成功；conflict、in-progress 和 invalid binding 显示不同修复动作。

#### P0-5 候选代码形成发布基线

- 收口显式拓扑、Supervisor、Provider resilience、runtime facts、Workspace 和 Studio 的 hunk 归属。
- 使用 R12/R14/R15 原始 Prompt、真实 capability gap 和成功链完成当前 Desktop E2E。
- 在 clean candidate 上完成聚焦测试、Desktop E2E、root verification 和新 HEAD verification。

### P1：理解成本和响应感

- Proposal 只保留一个固定 review surface 和一个 Approve & start；提供阶段、关键路径、并行、人工决策、Agent 分工概览。
- 默认隐藏 `review_ready`、IDs、raw JSON、Legacy reply 等协议字段。
- Conversation、Run book、Activity、Summary 不再重复同一结果；最终交付物优先。
- 任务树增加 Active、Needs me、Completed、Archived 和筛选；Unassigned legacy 默认折叠。
- 模型只在 Agent 设置或用户明确声明时选择；运行页只在展开详情时解释实际绑定。
- 记录 provider first-token、snapshot-to-paint、full/partial render 次数和长任务 P95；再拆分当前整块 `innerHTML` 更新，避免凭感觉归因“模型慢”或“UI 慢”。

### P2：Builder 和产品工程

- 在当前候选上重跑真实鼠标 Workflow Builder E2E。
- 将现在的 `Loop` 改名为 `For each / parallel`；真正的受控反馈循环单独定义 max iterations、budget、exit condition 和 human escalation。
- Inputs/Outputs contract 升为首层结构化 UI，不藏在 raw JSON。
- 收敛三个独立滚动区、小字号、英中混排、键盘导航和 320/390/768 响应式体验。
- 拆分当前约 24,583 行 `app.js`、19,241 行 `styles.css` 和 310 处 9-11px 字号声明；先按 task shell、conversation、activity、proposal、registry、settings 和 data client 建立模块边界。

## 7. 本阶段明确不做

- 不建设跨 Provider 的模型能力评分和自动选优系统。
- 不在用户没有声明时要求选择节点模型。
- 不重写已经通过 R5/R6 的 AgentDag 通用控制流。
- 不先增加 Voice、消息渠道或更多 Dashboard 面板。
- 不再次从零重写 Workflow Canvas；先修语义和当前 Desktop E2E。
- 不用测试全绿替代真实用户流程验收。

## 8. 验收标准

完成 P0 后，首次使用者必须能在任意时刻不进入 Advanced 就回答：

1. 当前任务处于哪个阶段。
2. 哪些 Agent 正在工作，各自负责什么。
3. 当前节点最近完成了什么真实动作和产出。
4. 是否需要用户介入，以及唯一主动作是什么。
5. 任务是否真正完成，交付物在哪里，是否仍有阻塞。

同时必须通过：刷新、断连、Control Plane 重启、重复 Continue、重复 Apply 和聚合失败场景；任何情况下不得重复执行已提交的副作用。

## 9. 证据入口

- AgentDag R6：`docs/evidence/agent-dag-control-flow-e2e-20260804/`
- Auto DAG 历史失败：`docs/evidence/desktop-auto-dag-long-task-e2e-20260802/`
- Auto DAG R14/R15：`docs/evidence/2026-08-03-auto-dag-r14-terra/`、`docs/evidence/2026-08-03-auto-dag-r15-terra/`
- Conversation/Preview 旧基线：`output/tw01-tw04-electron-e2e-2026-08-01/`
- 本轮临时 PM 截图：`C:/Users/shaw3/AppData/Local/Temp/my-mate-pm-audit-20260805/`

本轮没有修改实现代码、运行数据、Provider 凭据或历史证据。
