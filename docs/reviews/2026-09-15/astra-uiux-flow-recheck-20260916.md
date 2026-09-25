# Tasks 主路径独立复核（2026-09-16）

> 时点说明：本文保留 2026-09-16 03:23 UTC 附近的修复前发现和原始代码行，不代表后续源码仍存在全部缺陷。草稿/队列、创建失败、异步归属和 usage 状态已有连续性修复；当前结论以 `task-continuity-implementation-review-0916.md` 与 `uiux-current-review-20260916.md` 为准。本文旧缺陷复现脚本不是最终包验收命令。

范围：当前未提交工作树，重点新建任务、任务切换、运行状态、审批与失败恢复、DAG 详情层级。只新增本报告与临时复核证据；未修改产品代码，未启动或结束服务，未调用 Provider。本轮不是 Electron 使用验收，不重新给体验打分。

先核对 [总评审](C:/project/my-mate/docs/reviews/2026-09-15/uiux-current-review-20260916.md) 与 [主路径评审](C:/project/my-mate/docs/reviews/2026-09-15/uiux-primary-path-current-20260916.md)。主要方向仍适用，但连续性和失败恢复的风险比文案与层级问题更具体，应先处理下列五项。

## 已有结论的适用边界

- 四阶段 guidance 仍未接入中心主路径：[app.js:22039](C:/project/my-mate/apps/studio/src/app.js:22039) 只生成 decision 与 conversation。`renderGeneratedMissionWorkspace` 仍无调用入口。decision 类型混用仍成立；旧报告中 guidance 模型行号已漂移，现在文件审阅在 [task-guidance-model.js:240](C:/project/my-mate/apps/studio/src/task-guidance-model.js:240)，计划确认在 255，审批/输入在 276。
- 新建任务摘要仍固定 `Agent / Automatic routing`：[app.js:22028](C:/project/my-mate/apps/studio/src/app.js:22028)。但模型选择器已明确 `Main Agent replies only`：[task-composer-view.js:46](C:/project/my-mate/apps/studio/src/task-composer-view.js:46)。准确问题是归属摘要不可信，不是完全没有模型作用域说明。
- DAG 已有实际渐进呈现，不能概括为“技术细节全部默认展开”：Tasks rail 中 [app.js:22174](C:/project/my-mate/apps/studio/src/app.js:22174) 使用 `details`；待确认、阻塞等情况才自动展开；[app.js:22158](C:/project/my-mate/apps/studio/src/app.js:22158) 保留原地 Approve/Reject/Input。节点显示目的、Agent、依赖与状态，再按需打开 Agent；已分配 Agent 的方案步骤也把 contract 放在 [app.js:20653](C:/project/my-mate/apps/studio/src/app.js:20653) 的 Technical details。高级 DAG 页面密度高不等于主 Tasks 同样密集。
- Workflow 检查抽屉缺持续刷新仍成立。关闭抽屉会清 inspection，关闭后重开会重新请求；不能把“已打开时复用缓存”扩写成“关闭重开也永远不刷新”。初始 focus timer 缺顶层保护仍需实际窗口时序验证。
- 临时 source-function 检查不能证明字号、焦点、空间密度与用户操作速度。主审报告的原生窗口阻挡也不在此被当成业务失败复现。

## 1. P1：草稿与已接收的等待消息没有任务归属，切换会串内容或丢内容

**代码与可执行证明。** 普通任务切换调用 [app.js:25543](C:/project/my-mate/apps/studio/src/app.js:25543) 的 `prepareWorkspaceSessionChange`；该函数不保存/恢复 `planner.intent`，但 [app.js:3646](C:/project/my-mate/apps/studio/src/app.js:3646) 清空 conversation queue。两个输入面板都直接显示共享 intent，见 [app.js:21491](C:/project/my-mate/apps/studio/src/app.js:21491) 与 [app.js:22003](C:/project/my-mate/apps/studio/src/app.js:22003)。新建任务又在 [app.js:11966](C:/project/my-mate/apps/studio/src/app.js:11966) 直接清空 intent。

运行中按发送会显示 `Message queued`，将文本放入内存队列并清输入：[app.js:11610](C:/project/my-mate/apps/studio/src/app.js:11610)、[app.js:13033](C:/project/my-mate/apps/studio/src/app.js:13033)。它在 drain 前没有提交为后端消息。函数复现得到：A→B 后输入仍是 A 的草稿，而已显示 Waiting queue 的 A 消息变成空数组；点击 New task 后共享草稿为空。

**用户影响。** 用户以为“切换查看别的任务”是无损操作，却可能把 A 的指令发到 B，或者发现已点击发送的排队消息消失。这比视觉不一致更直接损害信任。

**建议。** 最小实现先按 session（新建按 workspace）保存草稿和等待队列；切换仅切显示归属。排队消息应继续归属于原任务，或明确保留为该任务待发送项。输入引用和待附加文件一起纳入保存边界。

**验收。** A 写未发送草稿，B 写另一草稿，往返后各自恢复；A 运行时发送两条排队指令，切 B/新建再回 A，消息仍可见且恰好执行一次；任何 A 消息不得进入 B。函数行为已证明，实际发送、文件 chips 与窗口操作仍待 Electron 验证。

## 2. P1：新任务创建失败后，原输入已清空，忙状态未清理，错误可能完全丢失

**代码与可执行证明。** [app.js:13103](C:/project/my-mate/apps/studio/src/app.js:13103) 在 `/api/sessions` 返回前设置 planning、清空 intent、建立 accepted stream。若创建请求拒绝，`sessionId` 仍未生成；[app.js:13253](C:/project/my-mate/apps/studio/src/app.js:13253) 的 finally 直接 return，跳过清理与 render。

正常新建入口把 selectedSessionId 设为 null：[app.js:11964](C:/project/my-mate/apps/studio/src/app.js:11964)。临时 stream 的 sessionId 则为 `""`：[app.js:13110](C:/project/my-mate/apps/studio/src/app.js:13110)。[app.js:3661](C:/project/my-mate/apps/studio/src/app.js:3661) 严格匹配归属，因此 catch 不记录该错误。

两种初始值均已复现：null → `intent="" / planning=true / error=null / stream=accepted`；空字符串 → error 有保存，但仍 `planning=true` 且 finally 不 render。不能把两种情形都描述为“错误未写入”。也不能笼统说发送按钮永远禁用，因为 `planningBlocksTaskComposerSend` 还判断 sessionId。

**用户影响。** 服务暂时不可用时，用户输入消失，界面无法可靠解释任务是否创建，附件入口可能仍呈忙状态；用户可能重复提交或误以为还在等待。

**建议。** 以 requestId 与创建前的选择代次追踪尚未有 sessionId 的请求；失败时恢复原草稿、清理该请求的 busy/stream，并呈现可重试错误，同时不覆盖用户后来在别处输入的内容。

**验收。** 让创建请求返回一次 503/网络错误：完整输入保留，错误可见，忙状态结束，再点重试只创建一项任务；失败返回前切 B 时，不改变 B。这里只注入 mock 请求拒绝，未修改真实服务或 Provider。

## 3. P1：执行方式保存的旧请求可以把当前任务抢回去

**代码与可执行证明。** [task-composer-controller.js:16](C:/project/my-mate/apps/studio/src/task-composer-controller.js:16) 等待 execution-route PUT 后，无条件 `loadSessionWorkspace(sessionId, false)`。它使用开始保存时的 A，但未核对当前是否已切 B。真实接线见 [app.js:10646](C:/project/my-mate/apps/studio/src/app.js:10646)。

这不是仅凭 stub 参数推断：真实 loader [app.js:10350](C:/project/my-mate/apps/studio/src/app.js:10350) 默认不要求 selected session ownership；命中 A 缓存时，[app.js:10391](C:/project/my-mate/apps/studio/src/app.js:10391) 立即写入 A 的 detail 与 selectedSessionId；请求完成也会在 [app.js:10443](C:/project/my-mate/apps/studio/src/app.js:10443) 重新选 A。复现分别运行真实 controller 与真实 loader：切 B 后完成 A 的保存仍发起 A 加载；带 A 缓存的实际 loader 将 B 改为 A。

**用户影响。** 用户在 B 阅读或准备输入时突然返回 A，可能误发下一条消息；它也会与共享草稿问题叠加。现有“发送完成不覆盖新任务”的 ownership 保护未覆盖这个旁路。

**建议。** 复用现有 requiresSelectedSession/selectionGeneration 合同；保存成功更新 A 的数据，但只在仍选 A 时刷新可见面板、写错误或收起当前菜单。

**验收。** A 的 execution-route PUT 人为延迟，立即切 B，分别让 PUT 成功/失败；B 的标题、URL、草稿、模型与弹出菜单保持 B。无缓存与有缓存均覆盖。本轮为函数控制时序证明，未宣称原生窗口复现。

## 4. P1：纯对话任务耗尽重试后，模型已有失败动作，主路径却可能没有可见入口

**代码与可执行证明。** [task-guidance-model.js:176](C:/project/my-mate/apps/studio/src/task-guidance-model.js:176) 对 checkpoint failed/error 明确生成 `Review failure`。但没有 pending decisions/proposal 时，[app.js:21096](C:/project/my-mate/apps/studio/src/app.js:21096) 的 decision queue 返回空；对话恢复提示 [app.js:21461](C:/project/my-mate/apps/studio/src/app.js:21461) 只处理 resumable/waiting_human，未处理 failed/error。

失败动作虽然存在于右侧 guide，[app.js:22127](C:/project/my-mate/apps/studio/src/app.js:22127)，但 [task-workspace-model.js:1002](C:/project/my-mate/apps/studio/src/task-workspace-model.js:1002) 的 hasTaskActivity 不把失败 checkpoint 算作活动；[app.js:22406](C:/project/my-mate/apps/studio/src/app.js:22406) 会挡住无 DAG、工具、审批和产物的纯对话任务 rail。可执行 fixture 得到 guidance.phase=recovery、decisionMarkup 为空、railVisible=false。

**用户影响。** 最需要解释“任务没完成、保留了什么、接下来做什么”的终态，可能比普通超时 resumable 提示更安静；已有聊天错误文本不能替代稳定恢复入口。

**建议。** 中心主路径直接展示失败 checkpoint 的状态和真实可用动作，无需为了出现一个恢复按钮创建空 Workflow。只向后端确认为可恢复的任务提供 Continue/Retry。

**验收。** 纯对话在未生成工具活动/产物前达到不可自动重试的 failed checkpoint：中心应看到失败原因、保存状态和一个有效下一步；无须先打开高级 DAG。模型 fixture 与可见性条件已证明，真实后端是否产生该完整组合及窗口效果仍待验收。

## 5. P2：本地 stream 尚未恢复时，Usage 把持久 running 状态改称 completed

**代码与可执行证明。** [app.js:12968](C:/project/my-mate/apps/studio/src/app.js:12968) 读取 checkpoint/completion 状态后，只要没有本地 active stream，就把 running/in_progress/active 改成 completed。实际函数 fixture 输入 checkpoint=running、stream=null、无 wait_state，Usage 输出的状态投影为 completed。

切换会清本地 stream：[app.js:3645](C:/project/my-mate/apps/studio/src/app.js:3645)；`conversation.active` 事件随后可在 [app.js:7310](C:/project/my-mate/apps/studio/src/app.js:7310) 重建。因此准确结论是重连/切换过渡或流缺失时会误称完成，不是后台任务一定停了或永久无法恢复；wait_state 也可能覆盖该 fallback。

**用户影响。** 当侧栏任务仍显示运行，展开 Conversation usage 却显示完成，用户无法判断是否该等待、刷新或重复发起。它会放大现有“状态不可信”的感受。

**建议。** 缺本地流只表示未连接或正在同步；保持后端 running，必要时加“正在恢复连接”，完成必须有终态证据。

**验收。** 主 Agent 运行中切 A→B→A、延迟恢复 active 事件，Usage 不出现 Completed；断开流但保留后端 running 时同样如此；收到真实终态后才显示完成。过渡持续多久、是否肉眼可见需实际窗口检查。

## 验证记录

使用仓库已有 `createAppRenderHarness` 执行当前 app.js 实际函数，真实导入 composer controller 与 guidance/workspace 模型；仅 DOM、网络、格式化和外围刷新为 fixture。共 8 个场景断言通过，其中创建失败分别检查 null 与空字符串。没有运行正式全量测试，也没有假装这些结果是应用 E2E。

- [可重跑只读脚本](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/flow-probe.mjs)
- [结果、场景和源码 SHA-256](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/flow-probe-results.json)

从仓库根目录执行：`node tmp/review-current/uiux-recheck-0916/flow-probe.mjs`。脚本只写自身旁边的结果 JSON。后续原生验收优先顺序：草稿/队列归属 → 创建失败恢复 → 保存请求完成后的任务归属 → failed checkpoint 提示 → 重连状态一致性。
