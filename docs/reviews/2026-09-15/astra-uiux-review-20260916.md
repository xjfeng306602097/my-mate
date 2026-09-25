# My Mate Studio/Desktop UI/UX 独立评审（2026-09-16）

## 结论

当前界面已经具备可用的“对话 + 工作区 + 执行抽屉”骨架，状态模型和审计能力明显强于普通聊天产品；但主路径仍把内部编排概念直接暴露给用户，导致第一次使用时不知道该选什么、执行中不知道系统正在做什么、失败后不知道下一步该做什么。体验评分为 **5.9/10**，适合内部工程用户，尚未达到 Codex/Hermes/DeepSeek Harness 那种“默认路径几乎无需解释”的完成度。

本次为只读评审，依据 `apps/studio/src` 源码、Studio UI 测试以及当前信息架构；没有修改产品文件，也没有执行会改变 Provider、Task 或 Workspace 的动作。

## 量化评分

| 维度 | 分数 | 依据 |
|---|---:|---|
| 可发现性 | 5.5/10 | New task 可见，但 Workspace、Model、DAG 三个选择被压缩在同一 composer；Settings/Provider/Skills/Runtime 被归到 Advanced。 |
| 认知负荷 | 5.0/10 | 用户同时面对 Main Agent、temporary delegation、DAG Proposal、workflow template、review gate 等多套术语。 |
| 状态可见性 | 7.0/10 | 有状态点、活动抽屉、运行指标、Agent inspection；但仍有原始 snake_case 和“当前结果/最终结果”语义漂移。 |
| 错误恢复 | 6.0/10 | timeout、checkpoint、Retry/Continue 已存在；恢复动作分散，失败原因与建议动作常分离。 |
| 一致性 | 5.5/10 | 同一状态在 conversation、DAG list、workflow drawer 使用不同文案和颜色规则；“DAG”既是设置标签又是内部实现名。 |
| 可访问性 | 6.0/10 | 许多按钮有 aria-label、live region 和 focus-visible；但 drawer 没有明确焦点管理/关闭返回焦点契约，tab/tabpanel 结构不完整。 |
| 视觉与密度 | 6.0/10 | 轨道、卡片、抽屉层次清楚；但侧栏 overlay、密集 metadata、多个低对比小字造成视觉噪音。 |

## P1：应优先处理

### P1-UI-1：主 composer 把内部 DAG 概念当作用户入口

`apps/studio/src/task-composer-view.js:58-67` 将执行选择器标题固定为 `DAG`，说明中同时出现 Main Agent、temporary delegation、reviewable DAG Proposal；`apps/studio/src/app.js:21930-21949` 又把 Model、Workspace、Execution mode、Start task 集中在一个窄 toolbar。对于普通用户，“DAG”不是可操作目标，且无法判断 Auto 与 Main Agent only 的实际差别。

**最小改法：** 将可见标题改成“执行方式”，首屏只显示 `自动（推荐）` 和 `仅主 Agent`；把 Workflow/DAG 放进“高级执行方式”折叠区。首屏显示一行可读的解释，例如“自动：需要时会并行委派并在完成后汇总”。保留内部 route 值和现有协议。

### P1-UI-2：运行状态可见但不够可行动

`apps/studio/src/task-activity-view.js:143-182` 的 workflow drawer 展示 `running/waiting_human/failed/cancelled` 及计数，但 `task-workflow-step` 直接使用 `String(node.status).replaceAll("_", " ")`；`apps/studio/src/app.js:19821-19822` 的 DAG 列表和详情也直接输出 `dag.status`。用户会看到 `waiting human`、`agent_task`、`state r3` 等实现字段，同时“Current result”在运行中只说“重新打开刷新”。

**最小改法：** 统一状态字典（运行中、等待你的决定、已完成、失败、已取消），每个非终态必须同时提供 `下一步`，例如“批准工具调用”“继续任务”“重试汇总”。隐藏 `state rN`、`node kind`、原始 error code 到“技术详情”。

### P1-UI-3：执行抽屉是 overlay，但交互焦点和上下文不完整

`apps/studio/src/task-activity-view.js:175-186` 使用 `role="dialog" aria-modal="true"` 的 backdrop/drawer；`apps/studio/src/styles.css:8260-8275` 将轨道绝对定位为覆盖层。代码中未见 focus trap、Escape 关闭后的原触发按钮恢复焦点、drawer 标题 `aria-labelledby` 或打开时的焦点移动契约。轨道在宽屏还通过 `padding-right` 预留空间（`styles.css:8205-8210`），容易让用户误以为主对话被重新排版而不是打开了侧面板。

**最小改法：** 打开时把焦点移到 drawer 标题或关闭按钮；Tab 循环限制在 drawer；Escape 和关闭按钮都恢复到原触发器；加 `aria-labelledby`。宽屏改为明确的可切换“右侧检查器”，显示遮罩/标题，并在标题处注明“不会中断任务”。

### P1-UI-4：Proposal → 确认 → 执行的状态机没有单一视觉主线

`apps/studio/src/app.js:21389-21397` 同时渲染 checkpoint notice、`Plan ready for review`、`Workflow suggested`；`apps/studio/src/app.js:21019-21042` 又渲染 Execution plan/Decision/Progress band。不同条件下主按钮可能是 Review plan、Review workflow plan、Continue、Retry，位置和颜色由多个 band 决定。用户容易把“建议的 Workflow”误认为已经创建，或把“Review plan”当成执行。

**最小改法：** 为任务提供固定四步进度头：`理解需求 → 审阅计划 → 执行中 → 交付结果`，当前步骤只允许一个 primary action；所有其他操作变成次级动作。Proposal 卡片明确显示“尚未创建运行”，确认后显示唯一的“开始执行”。

## P2：应随后处理

### P2-UI-1：Workspace/Agent 归属仍然隐含

`apps/studio/src/app.js:21933-21940` Workspace picker 只显示名称和 root path；没有显示“此 Task 将归属哪个 Workspace/Agent”，也没有在运行中锁定归属的可见提示。此前出现过 task 被放入 Unassigned/Unsigned 的问题，UI 层缺少可验证的归属摘要。

**最小改法：** Start task 前显示 `Workspace / Agent / Model` 三项摘要；创建后在 conversation header 固定显示并可复制；切换 Workspace 时给出“新建任务将归属 X”的确认式文案。

### P2-UI-2：并行第二会话的发现性和执行反馈不足

导航 tabs（`apps/studio/src/app.js:16031-16045`）将 Tasks、Scheduled、Inbox、Advanced 分开，但新 Task 入口依赖项目行上的 `New task`（`app.js:20210`）。正在执行时若用户创建第二 Task，页面没有显式的“后台任务仍在运行”队列摘要，容易误解为 conversation changed/中断。

**最小改法：** 在全局 Tasks tab 增加固定的 running counter 和每个 Task 的 spinner；New task 永远可用并打开独立 draft；切换时保留前一任务的运行 badge 和“后台继续”提示。

### P2-UI-3：错误恢复文案分散且技术化

`apps/studio/src/app.js:21387-21389` 已有 timeout/provider rejection/checkpoint 文案，但 DAG 汇总失败在 `app.js:19809` 只显示 `Final summary failed` 和错误消息；低层 `error_code` 在 `task-activity-view.js:166` 直接出现在步骤 metadata。错误、影响范围、推荐动作应在一个卡片内完成。

**最小改法：** 错误卡片固定三段：发生了什么、已保存什么、现在可以做什么；技术 code 放 `<details>Technical details</details>`。对于汇总失败明确“子 Agent 结果已保留，只重试汇总”。

### P2-UI-4：Advanced 信息架构过宽

`apps/studio/src/app.js:16038-16043` 把 Build、Operate、System、Legacy records 全部挂在 Advanced；Provider、Skills、Runtime 对新用户是核心配置，却被放在一个“Advanced”二级入口中。

**最小改法：** 保留 Advanced 作为技术入口，但增加 Settings 一级入口，按 `Models & Providers / Agents & Skills / Runtime / Audit` 分组；Legacy records 默认折叠并从主导航移除。

### P2-UI-5：视觉状态依赖颜色和小圆点

`apps/studio/src/styles.css:9226-9242` 主要通过颜色与 pulse 表示运行状态；`task-activity-view.js:102-105` 的 activity item 也只在左侧 marker 体现 tone。色觉差异、远距离观察和 reduced-motion 用户无法可靠区分 running/waiting/success。

**最小改法：** 每个状态点同时有文字、图标或 `aria-label`；为 `prefers-reduced-motion` 关闭 pulse；waiting/failed 增加明确图标和“需要操作”标签。

### P2-UI-6：技术信息默认暴露，结果信息反而不突出

DAG 节点卡片 `app.js:19822` 把 Agent 版本、tokens、tools left、cost、depends_on、condition 全部放入节点卡；对交付用户最重要的输出文件和验收结论需要下拉或另一个 tab 才能看见。

**最小改法：** 节点卡默认只显示名称、目的、状态、结果摘要；成本、依赖、条件、binding snapshot 收进 Technical details。Outputs/Acceptance 放在同一层级并固定可见。

## 已有的正向基础

- `task-workspace-model.js:1-6, 514-567` 已统一了不少运行阶段和进度聚合逻辑。
- `task-activity-view.js:91-110` 有筛选、数量、加载更多和 live status，适合扩展成状态中心。
- `app.js:21387-21418` 已覆盖 checkpoint、queue、附件、引用、停止并保存进度；功能完整度高。
- `agent-inspection-view.js:201-275` 对 Agent running indicator、工具动作和事件时间线有较完整的可视化基础。
- 现有测试覆盖 session switch、queue、timeline、workflow activity、proposal presentation 和 accessibility 属性；但多数是 HTML/source contract，尚缺真实 Electron 窗口中的焦点、遮罩、缩放和并行 Task 操作验收。

## 建议落地顺序

1. 先做 P1-UI-1/2/4：简化执行入口，统一状态与单一主动作；这会直接降低首次使用和 DAG 误解。
2. 接着做 P1-UI-3：为右侧执行抽屉补全焦点、Escape、恢复焦点和遮罩行为。
3. 做 P2-UI-1/2：把 Workspace/Agent/Model 归属和后台并行运行做成全局可见事实。
4. 做 P2-UI-3/4/5/6：统一错误卡片、Settings 信息架构、非颜色状态和技术信息折叠。
5. 用真实 Electron 窗口验证：新建两个 Task、切换 Workspace、一个 Task 运行时新建另一个、Proposal 审阅/确认/拒绝/重试、Provider 失败恢复、刷新后 drawer 和焦点状态。

## 与成熟 Agent 产品的差距判断

My Mate 的执行/审计深度已经接近成熟 Agent harness，尤其是 DAG 节点证据、Agent inspection 和 checkpoint；当前主要差距在 **信息架构和主路径表达**，而非功能数量。Codex 类产品通常把“执行方式、模型、工作区”压缩成可理解的默认值，并把内部 orchestration 隐藏到可展开详情；My Mate 目前反过来，默认暴露 orchestration 术语和原始状态。先完成上述 P1 项，用户体感会比继续增加 DAG 字段或统计指标更明显。
