# Desktop / Studio UI·UX 复审

日期：2026-09-24
评审对象：分支 `claude/core-phase-ab-20260923`（与本地仓库同一棵树），`apps/desktop` + `apps/studio`
证据：本机 `docs/evidence/uiux-review-20260924/`（19 张真实运行截图；该目录被 `.gitignore` 忽略，不入库）；复测脚本 `apps/studio/scripts/uiux-review/`（入库）
前置文档：doc 130（2026-09-18 UI·UX 审计）
交付用途：交 Codex 跟踪执行。§6 的工单 ID 为 U-xx，永不重编号。

---

## 0. 结论

1. **底子还在，问题集中在「状态」和「版面」两件事上。** 首次启动、新建 Workspace、输入框和执行方式的说明都清楚，Markdown 回复渲染正常，无障碍扫描只发现 2 处问题。真正伤害体验的是：
   - **同一个任务状态，界面上有 7 种说法。** 一个因模型服务 503 卡住的任务，同一屏里同时出现 `Awaiting confirmation`、`Blocked 0/3`、`Waiting for approval`、`Waiting for your decision`、`Waiting for you`、`1 decisions need you`，侧栏里又叫 `Monitor execution`（截图 12、16）。只问了用户两个澄清问题的回复被标成 `Completed`（04）。
   - **会话区太小。** 1280×720（Windows 笔记本 150% 缩放的常见视口）下会话滚动区只有 148px，1440×900 下 262px，输入框的发送按钮被挤出屏幕（09、16）。
   - **所有提示都是绿色的全局横幅，并且会跟着你跑。** `state.notice` 有约 190 处赋值，一律渲染成 `alert success`（app.js:1522）。「模型没有调用 dag_propose」这种错误也是绿色的；「Confirmed proposal prop_… Agent DAG agent_dag_… is starting.」在任务完成后仍然挂在 Scheduled、Advanced、Settings 顶部（13）。
2. **三个流程会把用户带进死胡同，根因在 harness，表现在 UI 上。**
   - 追问「请分两路并行调研……」时，系统要求 Main Agent 调用 `dag_propose`，调用后又以「没有跨过工作流门槛」拒绝，最后对用户说「所选模型没有调用 dag_propose，请重试或切换模型」（05）。原因是授权看的是 `session.current_goal`（首条消息），而「必须调用」的判断看的是最新一轮。
   - 首条就写「用工作流并行调研……」时，拓扑解析的正则认不出这句中文，计划被标为不可审阅，任务暂停，提示「Regenerate the execution plan while preserving the explicit DAG requirements」，没有任何可操作的出口（06）。
   - 模型服务一次 503，节点就变成人工关卡，显示原始内部文本「The Agent reached its completion-attempt limit … Choose continue, accept_partial, or stop.」，下面的按钮却是 `Submit & continue` / `Reject`（12）。
3. **完成之后找不到结果。** 工作流跑完、审核通过，Outputs 页签写着「No outputs yet — The task is still in conversation and has not returned a deliverable」（11）；节点结果预览把 Markdown 压成一行原文（`## … | 产品 | 档位 | |---|---|`）；审核第一轮退回、三个节点重跑，界面只显示「5 of 5 succeeded」（10）。
4. **doc 130 的 15 条：已修 2 条，部分修复 5 条，未修 7 条，1 条本次无法判断。** 详见 §2。
5. **建议顺序：** 先做一周内可见的 XS/S 改动（通知系统、文案与内部 ID、重复按钮、输入细节、字符串拼接）；然后和后端一起做统一状态和失败恢复；再改任务页版面与计划评审。见 §5。

---

## 1. 评审方式

- **运行真实 Desktop。** 在 Linux 云端用 Xvfb 启动 Electron 40（`apps/desktop`，开发模式），由 Desktop 自己拉起 Control Plane、Gateway、Studio；通过 CDP 截图和操作。原生选目录对话框在主进程里替换为固定目录。
- **内容用真实口吻。** 没用验收 fixture（它的节点名和回复都是 `ACCEPTANCE_PLAN_…` 这类机器串，doc 130 的部分结论受此影响）。自写一个确定性 Provider（`apps/studio/scripts/uiux-review/provider.mjs`），中文业务内容：周报邮件、三家竞品定价调研、审核先退回一次再通过、CRM 节点返回 503。
- **场景：** 首次启动、新建 Workspace、普通回复、澄清提问、三种说法的工作流请求、计划评审与批准、执行中、完成、失败；Inbox、Scheduled、Advanced（Agents、Memory、Runtime dashboard）、Settings、命令面板。
- **视口：** 1920×1080、1440×900、1280×720、1024×768、768×1024、390×844。
- **其他检查：** axe-core 4 扫描 3 个页面；读代码确认文案来源、状态标签的生成位置、键盘处理。
- **局限：**
  - Linux 下没有微软雅黑，标题里中英混排的字重不一致（`Notion AI`、`Runwise` 比中文粗）可能只是本机字体问题，需在 Windows 上确认，本文不计入问题。
  - Provider 是确定性的，节点没有写文件，所以「文件型交付物」的展示没有覆盖。
  - Windows 高 DPI、深色系统主题、真实长会话（上百条消息）未覆盖。

---

## 2. doc 130 复查

| # | doc 130 的问题 | 现状 | 证据 |
|---|---|---|---|
| 1.1 | 同一屏多个互相矛盾的状态 | **未修，而且更严重**：卡住的任务同屏 7 种说法；侧栏与任务页不一致（任务页 `Paused`，侧栏 `planning`）；大小写不一（`Completed` / `completed` / `draft`） | 12、16、06 |
| 1.2 | 原始 JSON 直接进会话 | **部分修复**：Reviewer 的 JSON 已提取成一句摘要；但节点结果预览把 Markdown 压成一行原文 | 10 |
| 1.3 | 会话区没有信息量 | **大部分修复**：节点事件归到一条「Confirmed DAG proposal」消息下，带 Agent 名、状态和内容预览 | 10 |
| 1.4 | 标题被内部 ID 吃掉 | **部分修复**：fixture 标记没了，但标题就是用户原话全文，长中文标题占 2–4 行；内部 ID 转移到了 NEXT STEP 文案和横幅里 | 07、09 |
| 2.1 | 右侧 rail 几乎不增加信息 | **未修**：完成后 rail 只有「5 of 5 succeeded / Dynamic DAG」和一段说明；计划评审时又把整份计划塞进 300px 宽的 rail | 09、08 |
| 2.2 | 「Need a starting point?」默认折叠 | **已修**：默认展开 4 张卡。但卡片偏写代码（Build: Create a feature or app） | 01 |
| 2.3 | composer 下面重复一行摘要 | **已修** | 01 |
| 2.4 | 节点 chip 截断到无法区分 | **未修**，中文更明显：`调研 Noti…`、`调研钉钉 …`、`对比表与…` | 10 |
| 2.5 | 用量放在主导航底部 | **未修**：「Conversation usage 76.1K tokens」 | 09 |
| 3.1 | 字符串拼接缺空格 | **未修**：`Workflow details0/0`、`Workflow details5/5`、`No Workspace connectedAdd a folder` | 07、09、01 |
| 3.2 | 文件路径进主导航 | **未修**：Workspace 卡片下显示 `/tmp/claude-0…` | 02 |
| 3.3 | 窄屏是线性化的桌面布局 | **部分修复**：Workspace 树已折进「Workspaces & tasks」下拉；Settings 仍夹在导航和内容之间，390 宽首屏看不到会话 | 17 |
| 3.4 | 两个「New task」入口 | **未修** | 02 |
| 3.5 | 「Unassigned tasks」 | 新装环境没有出现，**无法判断** | — |
| §5 | 三层结构（下一步 / 对话 / 执行时间线） | **部分**：NEXT STEP 有了；但对话、计划评审、执行时间线仍在抢同一列，四步进度条仍不可点 | 07、09 |

---

## 3. 新发现

每条都给了截图编号和代码位置。代码位置都在 `apps/studio/src/` 或 `services/control-plane/src/` 下。

### 3.1 P0 —— 可信度与死胡同

**U-01 状态说法不统一，而且会说错。**
- 同一个卡住的任务：标题徽章 `Awaiting confirmation`、右上角 `Blocked 0/3`、节点 chip `Waiting for approval`、rail `Waiting for your decision`、节点卡 `Waiting for you`、NEXT STEP `1 decisions need you`、侧栏 `Monitor execution`（12、16）。
- 说错的情况：
  - 只问了两个澄清问题的回复记为 `Completed`（04）。这是后端行为：首轮只有澄清问题时记为已完成（doc 144 进展记录的「行为变化」第 2 条）。
  - 模型服务 503 被说成 `Waiting for approval`（12）。
  - 计划不可审阅时，四步进度条的「Review plan」却打了勾（06）。
- 根因：标签分别在 5 个模块里各自推导——`lifecycle-status-model.js`、`task-guidance-model.js`、`task-activity-view.js`、`task-workspace-model.js`、`agent-inspection-view.js`。
- 做法：
  - 后端下发一个面向用户的状态：进行中 / 等你回复 / 需要你决定 / 已暂停 / 已完成 / 失败 / 已取消。同时下发一句原因和一个主操作。
  - 前端所有位置只读这一个字段，不再自行推导。
  - 助手最后一句是在向用户提问时，状态为「等你回复」，而不是「已完成」。

**U-02 通知系统只有一种：绿色、全局、不消失。**
- `state.notice` 有约 190 处赋值，一律渲染成 `<div class="alert success">`（app.js:1522、24097）。
- 后果：
  - 错误也是绿色的（05）；
  - 「Confirmed proposal prop_… Agent DAG agent_dag_… is starting.」在任务完成后仍然挂着，并且跟着用户进入 Scheduled、Advanced、Settings（13）。
- 做法：
  - 分级：info / success / warning / error；
  - 分作用域：绑定任务的提示只在该任务里显示；
  - success 6 秒后自动消失；
  - 文案里不出现内部 ID；
  - 错误放在出错的位置旁边，不放在全局横幅里。

**U-03 任务页的会话区太小。**
- 实测会话滚动区高度：

| 视口 | 会话区高度 | 占比 |
|---|---:|---:|
| 1920×1080 | 442px | 41% |
| 1440×900 | 262px | 29% |
| 1280×720 | 148px | 21% |

- 在 1280×720 和 1024×768 下出现双层滚动，输入框的发送按钮被挤出屏幕（09、16）。
- 原因：从上到下依次堆叠标题区（长标题 2 行 + 状态 + 元信息）、全局横幅、NEXT STEP 卡片、「CONVERSATION / Task conversation」标题行、高输入框。
- 做法：
  - 不需要用户操作时，NEXT STEP 收成一行状态条；
  - 标题固定一行；
  - 输入框随内容增高（最少 1 行，最多约 40% 视口）；
  - 删掉「CONVERSATION / Task conversation」标题行，把搜索和活动入口并进标题栏；
  - 目标：1280×720 下会话区不少于视口的 55%。

**U-04 自然语言发起的工作流会走进死胡同。**
- 情况一：追问「请分两路并行调研……」。系统给了 `dag_propose` 并要求必须调用；调用后被 `durable_workflow_authorization_required` 拒绝；最后对用户说「所选模型没有调用 dag_propose，请重试或切换模型」（05）。
  - 授权只看 `session.current_goal` 和 `constraints_summary`（conversation-tools.ts:2031-2058）。
  - 「必须调用」的判断来自最新一轮（app.ts:9244、9360）。
  - 两者看的不是同一段文字。
- 情况二：首条写「用工作流并行调研……」。`dag-intent-topology.ts:310` 的正则认不出这句中文，计划被标为不可审阅，任务暂停，提示「Regenerate the execution plan while preserving the explicit DAG requirements」，没有下一步可做（06）。换成「两个独立调研分支……全部完成之后……」这种刚好命中正则的说法才能过（07）。
- 情况三：执行方式菜单只有「Automatic」和「Main Agent only」两项（04）。用户没法明确说「拆成工作流」，只能靠在原话里写「工作流 / 编排 / workflow / DAG」这些关键词触发（orchestration-policy.ts:50）。
- 做法：
  - 执行方式加一项「拆成工作流（先给我看计划）」；
  - 授权和「必须调用」看同一段文字（最新一轮加上目标）；
  - 拓扑不完全匹配时，照样展示计划，标出「这几处没看懂」，让用户确认或修改，不暂停；
  - 对用户的文案里不出现「模型没有调用某个工具」这类归咎模型的说法。

**U-05 失败恢复用的是内部文本和对不上的按钮。**
- 模型服务一次 503，节点就变成人工关卡：
  - 显示原文「The Agent reached its completion-attempt limit with unresolved work: Provider interrupted after 0 completed tool rounds; resume from persisted action evidence. Choose continue, accept_partial, or stop.」（agent-dag-runner.ts:5304）；
  - 按钮是 `Submit & continue` / `Reject`，和文案里的三个选项对不上；
  - 会话里同时出现后端返回的中文「模型服务暂时不可用，本轮已暂停……」，而界面其余部分是英文（12）。
- 做法：
  - 把失败分成：服务暂时不可用 / 工具出错 / 预算用完 / 审核退回 / 权限不足；
  - 每类配一句人话和对应操作：立即重试、换模型重试、跳过这一步、停止；
  - 瞬时故障先自动重试，显示倒计时，重试失败再来找用户。

### 3.2 P1 —— 信息架构与流程

**U-06 完成后找不到结果。**
- 工作流完成、审核通过，但：
  - Outputs 页签写「No outputs yet — The task is still in conversation and has not returned a deliverable」（11；app.js:22597）；
  - 节点结果预览把 Markdown 压成一行原文（10）；
  - NEXT STEP 写「The task is done」，没有主操作。
- 做法：
  - 完成时给一张结果卡：渲染后的最终答复、假设和待核实项；操作是复制、导出（Markdown / Word）、保存到 Workspace；
  - Outputs 页签列出终点节点的交付物；
  - 节点预览用和正文相同的 Markdown 渲染器，截断在块级元素边界上。

**U-07 计划评审挤在 300px 的 rail 里。**
- 主列大片空白，整份计划却在右侧窄栏里竖排（08）。
- 栏里出现的都是内部字段：`mission_brief`、`upstream_outputs`、`review_ready`、「Template not resolved」、「Confirmed not confirmed」；Proposal ID 溢出栏宽。
- 没有图，两路并行再汇合的结构看不出来。
- 「Review plan」主按钮在 rail 已打开时点了没有反应。
- 「Save Agent change」和「Approve & start」挨在一起，而且用户什么也没改。
- 做法：
  - 计划评审放进主列；
  - 用简单的泳道图画出并行与汇合；
  - 每一步只写：做什么、谁来做、交付什么；技术细节折叠；
  - 只保留一个主操作「确认并开始」，次操作「修改」。

**U-08 审核退回的那一轮看不见。** 日志显示审核第一轮退回（「对比表未标注假设」），两个调研和汇总各重跑一次，界面只说「5 of 5 succeeded」，每一步只出现一次（10）。做法：时间线和结果卡里显示「审核第 1 轮退回：原因；已修订」。

**U-09 任务标题就是用户原话。**
- 长中文原话占 2–4 行，把状态徽章挤到下一行（07、09）；
- 侧栏只剩 6 个字「用工作流完成竞品…」，几个任务开头一样时无法区分。
- 做法：生成不超过 20 个字的短标题，可以编辑；原话保留为第一条消息。

**U-10 重复的按钮和计数。**
- 首次启动时「Add Workspace」出现 3 次（01）。
- Scheduled 页有两个「New schedule」、两个「Refresh」（13）。
- Inbox 的「1 open」出现 3 次，而且主按钮是「Refresh」（03）。
- 「Task activity」在 rail 里出现两次；「Execution plan needs your review」在 NEXT STEP 和计划区各出现一次。
- 计划评审时有两个主按钮：「Review plan」和「Approve & start」。
- 做法：每屏只保留一个主操作；同一个计数只出现一次；Refresh 改成次要的图标按钮，或干脆去掉（页面本来就会自动刷新）。

**U-11 Inbox 名不副实。** Inbox 的说明是「Only decisions that can change or unblock a Task appear here」，但里面唯一的一条是用户刚刚看着完成的「Task completed」通知，而且计入了导航徽章（03）。做法：徽章只数需要决定的事；完成通知放进任务时间线或单独的「动态」分组。

**U-12 内部术语和 ID 出现在用户界面上。**
- 例子：`dag_propose`、DAG Proposal、Agent DAG、Dynamic DAG、「internal execution route」（app.ts:6081）、「explicit DAG requirements」、durable DAGs、Human Inputs、「bounded pre-authorization」、canonical memory、`hybrid_lexical_ngram_v1`。
- 会话标题栏里有 `sess_2026…` 会话 ID，回复头上有绿色的「review-model-1 / review-provider」和含义不明的「Memory 0」。
- 做法：
  - 建一份界面用词表；
  - 在 `desktop-ui-design-acceptance-e2e.mjs` 里加文本断言，主界面禁止出现 `prop_`、`agent_dag_`、`sess_`、`dag_propose`、`DAG`（doc 130 第 10 条的扩展）；
  - 模型信息挪到回复的悬停提示里。

**U-13 命令面板还是改版前的词汇。**
- 面板里是 Go to Orchestrator / Missions / Sessions / Subagents / Registry / Templates、「Open Runtime Graph」「Refresh Workspace — Templates, registry, missions, sessions, runtime」；任务显示为「Mission · Unrouted」（14；app.js:14467、3112）。
- 这和 4 个导航目的地（Tasks / Scheduled / Inbox / Advanced）对不上。
- 做法：命令面板和导航用同一套词；任务显示标题和状态。

**U-14 输入细节。**
- 失败的那一轮结束后，已经发出去的文字又回到了输入框里，容易重复发送（05）。
- 执行方式弹层按 Esc 和点外部都关不掉（05 里弹层一直开着）。
- 回车发送没有判断 `event.isComposing`（app.js 约 27249 行的 keydown 处理）。macOS 上用拼音输入法按回车确认候选词时，可能直接把消息发出去。Windows 的 Chromium 在输入法组字期间上报 `Process`，影响较小。一行即可修：`if (event.isComposing || event.keyCode === 229) return;`，建议在 macOS 上确认。

**U-15 三个互相重叠的「怎么跑」开关。**
- Settings 里的自主程度：Review first / Assisted / Autopilot（18）。
- 输入框里的执行方式：Automatic / Main Agent only（04）。
- 还有看不见的关键词路由（U-04）。
- 用户不知道哪个说了算。
- 做法：合成一个「这件事怎么做」选项：直接做 / 先给我看计划 / 放手做；Settings 里只保留默认值。

### 3.3 P2 —— 细节

**U-16 Advanced 区的数据和版面。**
- Unified Dashboard 显示 Sessions 0 / Runs 0 / Recent Failures 0，而此时有 5 个任务、1 个卡住的运行（15）。
- 「Mission Inspector」被右边缘截断（「Wai / for」）。
- Memory 页有三个没有标签的下拉框（active / all / all），还有两个主按钮「Start」和「Initialize Memory」（19）。
- 导航里有「Legacy records」。
- 文案语法：「1 active runs」「1 decisions need you」（task-guidance-model.js:389）。

**U-17 起步卡片偏写代码。** Explore / Build / Review / Fix（「Create a feature or app」「Resolve a problem」），和调研、写作、整理数据这类日常用法对不上。新建 Workspace 时填的描述也没有用来给出建议（01）。

**U-18 没有深色模式，也没有设计 token。**
- 样式约 2.2 万行（styles.css），有 307 种不同的十六进制颜色，只引用了 15 个 CSS 变量，没有 `prefers-color-scheme`。
- 绿色同时被用于成功、信息和错误（U-02），就是这个原因。
- 做法：先抽语义色（success / warning / danger / info / neutral / accent）和间距、字号 token，再做深色主题。

**U-19 侧栏 Workspace 卡片。** 卡片宽度固定，名字截成「pricing-re…」，旁边还有空位；卡片下显示路径；1280 宽时任务树出现横向滚动条（02、16）。

**U-20 语言策略。** 界面是英文，但后端的部分提示是中文（「模型服务暂时不可用……」「未使用所选模型完成规划……」），同一屏里中英混杂（05、12）。建议定下策略：后端只返回错误码和参数，文案由前端按语言渲染；考虑到主要用户，建议做 zh-CN 本地化。

**U-21 无障碍小修。**
- axe 只报出两处：新建任务页标题层级跳级（heading-order），以及卡住任务页 `.task-workflow-map` 的 ARIA 子元素不合法（aria-required-children，critical）。
- 其余基础不错：图标按钮都有 `aria-label`，有约 40 条 `:focus-visible` 规则，支持 `prefers-reduced-motion`。

---

## 4. 做对了什么（不要在改动中丢掉）

- **首次启动路径清楚。** 没有 Workspace 时，输入框明确提示「Add Workspace first」；Add Workspace 弹窗把「用已有文件夹」和「新建」分开，默认输出目录也填好了（01）。
- **执行方式的说明写得好。** 「How should this Task run? … You will be asked before a workflow starts.」这是全应用里最好的一段文案（04）。
- **工作流必须先确认再执行**，确认前能看到每一步的负责 Agent（07）。
- **节点事件已经归到一条消息下**，不再刷屏（10）。
- **正文 Markdown 渲染可靠**：中文表格、列表、分隔线都正常（02、10）。
- **无障碍基础扎实**（U-21）。
- **窄屏下 Workspace 树已经折进下拉**（17）。

---

## 5. 建议顺序

| 批次 | 内容 | 工作量 | 说明 |
|---|---|:--:|---|
| 1（一周内，立刻可见） | U-02 通知分级；U-12 文案与内部 ID（含 e2e 文本断言）；U-10 去重按钮；U-14 输入细节；doc 130 的 3.1 / 3.2 / 3.4 / 2.5 | XS–S | 纯前端，风险低 |
| 2（需要前后端契约） | U-01 统一状态；U-05 失败恢复；U-04 工作流入口与授权 | M–L | U-01 是前提：先定状态集合和「原因 + 主操作」的字段，再改各处显示 |
| 3（版面） | U-03 任务页版面；U-07 计划评审进主列；U-06 结果卡；U-08 审核回合可见 | M | 在 U-01 之后做，避免改两遍 |
| 4 | U-09 短标题；U-11 Inbox；U-13 命令面板；U-15 合并开关 | S–M | |
| 5 | U-16 至 U-21 | S–L | U-18 的 token 化工作量最大，可以和深色模式一起排期 |

**如果只能做两件事：** U-01（统一状态）和 U-03（会话区版面）。前者决定用户信不信这个界面，后者决定用户看不看得见在发生什么。

**和 doc 144 的关系：** U-01、U-04、U-05 的根因在 Control Plane（回合结果映射、编排授权、失败分类）。其中「首轮只有澄清问题记为已完成」来自 C-09 的对齐结果。改动时要同步更新 `conversation-turn-outcome` 的测试矩阵。

---

## 6. 工单（机器可读，Codex 只改 status）

```yaml
tickets:
  - {id: U-01, pri: P0, status: open, area: 状态, title: "面向用户的单一状态 + 原因 + 主操作，由后端下发；前端 5 个模块不再各自推导；提问即『等你回复』", anchors: "studio: lifecycle-status-model.js, task-guidance-model.js, task-activity-view.js, task-workspace-model.js, agent-inspection-view.js", verify: "6 个场景（普通、澄清、计划待审、执行中、服务失败、完成）下，标题徽章 / 侧栏 / NEXT STEP / rail / 输入框的状态词完全一致"}
  - {id: U-02, pri: P0, status: open, area: 通知, title: "notice 分级（info/success/warning/error）、按任务作用域显示、success 自动消失、文案不含内部 ID", anchors: "app.js:1522, 24097, 15920", verify: "确认计划后切到 Scheduled 看不到该提示；错误提示为红色且在出错位置旁"}
  - {id: U-03, pri: P0, status: open, area: 版面, title: "任务页会话区：NEXT STEP 无操作时收成一行、标题一行、输入框自适应、去掉会话标题行、单层滚动", verify: "1280×720 下会话区 ≥ 视口 55%，发送按钮可见，无嵌套滚动"}
  - {id: U-04, pri: P0, status: open, area: 流程, title: "工作流入口：执行方式加『先给我看计划』；授权与必须调用看同一段文字；拓扑未完全匹配时仍展示计划并标注；文案不归咎模型", anchors: "conversation-tools.ts:2031-2058; app.ts:9244, 9360; dag-intent-topology.ts:310; orchestration-policy.ts:50", verify: "『请分两路并行调研…』『用工作流并行调研…』『两个独立调研分支…』三种说法都能到可审阅的计划"}
  - {id: U-05, pri: P0, status: open, area: 流程, title: "失败分类与恢复操作：重试 / 换模型重试 / 跳过 / 停止；瞬时故障自动重试并显示倒计时；不显示内部原文", anchors: "agent-dag-runner.ts:5304", verify: "Provider 503 一次后自动重试成功；连续失败时显示人话与 4 个操作，不出现 accept_partial"}
  - {id: U-06, pri: P1, status: open, area: 结果, title: "完成结果卡（渲染后的答复、假设、复制/导出/保存）；Outputs 列出终点节点交付物；节点预览按 Markdown 渲染并按块截断", anchors: "app.js:22597"}
  - {id: U-07, pri: P1, status: open, area: 计划, title: "计划评审放进主列，泳道图显示并行与汇合，每步只写做什么/谁/交付什么，单一主操作", verify: "评审区不出现 mission_brief、upstream_outputs、review_ready、Proposal ID"}
  - {id: U-08, pri: P1, status: open, area: 透明度, title: "审核退回的轮次在时间线和结果卡里可见（原因 + 已修订）"}
  - {id: U-09, pri: P1, status: open, area: 标题, title: "生成 ≤20 字的可编辑短标题，原话作为第一条消息"}
  - {id: U-10, pri: P1, status: open, area: 版面, title: "每屏一个主操作、同一计数只出现一次、Refresh 降级", anchors: "首次启动 Add Workspace×3；Scheduled New schedule×2；Inbox 1 open×3"}
  - {id: U-11, pri: P1, status: open, area: Inbox, title: "Inbox 与徽章只计需要决定的事；完成通知进时间线或『动态』分组"}
  - {id: U-12, pri: P1, status: open, area: 文案, title: "界面用词表；e2e 文本断言禁止 prop_/agent_dag_/sess_/dag_propose/DAG 出现在主界面；修复字符串拼接缺空格", anchors: "app.js:22873, 20894; task-execution-route-model.js:140; app.ts:6081"}
  - {id: U-13, pri: P1, status: open, area: 导航, title: "命令面板改用 4 个导航目的地的词汇，任务显示标题和状态", anchors: "app.js:14467, 3112"}
  - {id: U-14, pri: P1, status: open, area: 输入, title: "发送后不回填输入框；执行方式弹层支持 Esc/点外部关闭；回车发送判断 isComposing", anchors: "app.js keydown ≈27249"}
  - {id: U-15, pri: P1, status: open, area: 设置, title: "合并自主程度与执行方式为一个『这件事怎么做』选项，Settings 只存默认值"}
  - {id: U-16, pri: P2, status: open, area: Advanced, title: "Dashboard 计数与实际任务一致；Mission Inspector 不截断；Memory 下拉框加标签；隐藏 Legacy records；复数语法", anchors: "task-guidance-model.js:389"}
  - {id: U-17, pri: P2, status: open, area: 冷启动, title: "起步卡片改为通用场景（调研、写作、整理数据、做计划），可参考 Workspace 描述"}
  - {id: U-18, pri: P2, status: open, area: 视觉, title: "抽语义色与间距/字号 token，再做深色主题", verify: "新增样式只用 token；语义色 5 种各自唯一"}
  - {id: U-19, pri: P2, status: open, area: 侧栏, title: "Workspace 卡片占满宽度、不显示路径、去掉横向滚动条"}
  - {id: U-20, pri: P2, status: open, area: 语言, title: "后端只返回错误码与参数，前端按语言渲染；评估 zh-CN 本地化"}
  - {id: U-21, pri: P2, status: open, area: 无障碍, title: "修 heading-order 与 .task-workflow-map 的 aria-required-children"}
```

进展记录格式：`YYYY-MM-DD · 工单 · 做了什么 · 证据（commit / 截图 / 测试名）`，追加在本文件末尾。

---

## 7. 截图索引

| 编号 | 场景 | 文件 |
|---|---|---|
| 01 | 首次启动 | `01-first-launch.jpg` |
| 02 | 普通回复完成 | `02-simple-reply.jpg` |
| 03 | Inbox 里的完成通知 | `03-inbox-notice.jpg` |
| 04 | 澄清提问被标为 Completed，执行方式弹层 | `04-clarification-completed.jpg` |
| 05 | 追问要求并行，被拒后归咎模型；绿色错误横幅 | `05-workflow-request-rejected.jpg` |
| 06 | 自然说法的工作流，拓扑解析失败后暂停 | `06-topology-paused.jpg` |
| 07 | 计划待审 | `07-plan-review.jpg` |
| 08 | 计划评审全貌（rail） | `08-plan-review-rail-full.jpg` |
| 09 | 完成后的任务页（1440×900） | `09-completed-small-conversation.jpg` |
| 10 | 完成后的会话全貌 | `10-completed-conversation-full.jpg` |
| 11 | Outputs：No outputs yet | `11-outputs-empty.jpg` |
| 12 | 模型服务 503 后的人工关卡 | `12-provider-failure-gate.jpg` |
| 13 | 全局横幅跟到 Scheduled | `13-global-stale-banner.jpg` |
| 14 | 命令面板旧词汇 | `14-command-palette-legacy.jpg` |
| 15 | Unified Dashboard 计数为 0 | `15-dashboard-zero-counts.jpg` |
| 16 | 1280×720 | `16-laptop-1280x720.jpg` |
| 17 | 390×844 | `17-narrow-390.jpg` |
| 18 | Settings 自主程度 | `18-settings-autonomy.jpg` |
| 19 | Memory（Advanced） | `19-memory-advanced.jpg` |
