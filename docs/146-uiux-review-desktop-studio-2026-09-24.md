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
  - {id: U-01, pri: P0, status: done, area: 状态, title: "面向用户的单一状态 + 原因 + 主操作，由后端下发；前端 5 个模块不再各自推导；提问即『等你回复』", anchors: "studio: lifecycle-status-model.js, task-guidance-model.js, task-activity-view.js, task-workspace-model.js, agent-inspection-view.js", verify: "6 个场景（普通、澄清、计划待审、执行中、服务失败、完成）下，标题徽章 / 侧栏 / NEXT STEP / rail / 输入框的状态词完全一致"}
  - {id: U-02, pri: P0, status: done, area: 通知, title: "notice 分级（info/success/warning/error）、按任务作用域显示、success 自动消失、文案不含内部 ID", anchors: "app.js:1522, 24097, 15920", verify: "确认计划后切到 Scheduled 看不到该提示；错误提示为红色且在出错位置旁"}
  - {id: U-03, pri: P0, status: done, area: 版面, title: "任务页会话区：NEXT STEP 无操作时收成一行、标题一行、输入框自适应、去掉会话标题行、单层滚动", verify: "1280×720 下会话区 ≥ 视口 55%，发送按钮可见，无嵌套滚动"}
  - {id: U-04, pri: P0, status: partial, area: 流程, title: "工作流入口：执行方式加『先给我看计划』；授权与必须调用看同一段文字；拓扑未完全匹配时仍展示计划并标注；文案不归咎模型", anchors: "conversation-tools.ts:2031-2058; app.ts:9244, 9360; dag-intent-topology.ts:310; orchestration-policy.ts:50", verify: "『请分两路并行调研…』『用工作流并行调研…』『两个独立调研分支…』三种说法都能到可审阅的计划"}
  - {id: U-05, pri: P0, status: partial, area: 流程, title: "失败分类与恢复操作：重试 / 换模型重试 / 跳过 / 停止；瞬时故障自动重试并显示倒计时；不显示内部原文", anchors: "agent-dag-runner.ts:5304", verify: "Provider 503 一次后自动重试成功；连续失败时显示人话与 4 个操作，不出现 accept_partial"}
  - {id: U-06, pri: P1, status: open, area: 结果, title: "完成结果卡（渲染后的答复、假设、复制/导出/保存）；Outputs 列出终点节点交付物；节点预览按 Markdown 渲染并按块截断", anchors: "app.js:22597"}
  - {id: U-07, pri: P1, status: open, area: 计划, title: "计划评审放进主列，泳道图显示并行与汇合，每步只写做什么/谁/交付什么，单一主操作", verify: "评审区不出现 mission_brief、upstream_outputs、review_ready、Proposal ID"}
  - {id: U-08, pri: P1, status: open, area: 透明度, title: "审核退回的轮次在时间线和结果卡里可见（原因 + 已修订）"}
  - {id: U-09, pri: P1, status: open, area: 标题, title: "生成 ≤20 字的可编辑短标题，原话作为第一条消息"}
  - {id: U-10, pri: P1, status: partial, area: 版面, title: "每屏一个主操作、同一计数只出现一次、Refresh 降级", anchors: "首次启动 Add Workspace×3；Scheduled New schedule×2；Inbox 1 open×3"}
  - {id: U-11, pri: P1, status: open, area: Inbox, title: "Inbox 与徽章只计需要决定的事；完成通知进时间线或『动态』分组"}
  - {id: U-12, pri: P1, status: partial, area: 文案, title: "界面用词表；e2e 文本断言禁止 prop_/agent_dag_/sess_/dag_propose/DAG 出现在主界面；修复字符串拼接缺空格", anchors: "app.js:22873, 20894; task-execution-route-model.js:140; app.ts:6081"}
  - {id: U-13, pri: P1, status: open, area: 导航, title: "命令面板改用 4 个导航目的地的词汇，任务显示标题和状态", anchors: "app.js:14467, 3112"}
  - {id: U-14, pri: P1, status: done, area: 输入, title: "发送后不回填输入框；执行方式弹层支持 Esc/点外部关闭；回车发送判断 isComposing", anchors: "app.js keydown ≈27249"}
  - {id: U-15, pri: P1, status: open, area: 设置, title: "合并自主程度与执行方式为一个『这件事怎么做』选项，Settings 只存默认值"}
  - {id: U-16, pri: P2, status: open, area: Advanced, title: "Dashboard 计数与实际任务一致；Mission Inspector 不截断；Memory 下拉框加标签；隐藏 Legacy records；复数语法", anchors: "task-guidance-model.js:389"}
  - {id: U-17, pri: P2, status: open, area: 冷启动, title: "起步卡片改为通用场景（调研、写作、整理数据、做计划），可参考 Workspace 描述"}
  - {id: U-18, pri: P2, status: open, area: 视觉, title: "抽语义色与间距/字号 token，再做深色主题", verify: "新增样式只用 token；语义色 5 种各自唯一"}
  - {id: U-19, pri: P2, status: done, area: 侧栏, title: "Workspace 卡片占满宽度、不显示路径、去掉横向滚动条"}
  - {id: U-20, pri: P2, status: open, area: 语言, title: "后端只返回错误码与参数，前端按语言渲染；评估 zh-CN 本地化"}
  - {id: U-21, pri: P2, status: open, area: 无障碍, title: "修 heading-order 与 .task-workflow-map 的 aria-required-children"}
  - {id: U-22, pri: P1, status: done, area: 进度, title: "进度悬浮在会话上方、不占版面，可收成一行只显示当前步骤；直接执行的任务也有可跟踪的子任务（主 Agent 清单）", anchors: "studio: task-progress-float.js; control-plane: task-checklist.ts, task-workspace-projection.ts", verify: "需要你决定 / 执行中 / 计划待审 / 已完成四种状态下会话区高度不因进度变化；直接任务拆成 3 步时进度逐项勾选"}
  - {id: U-23, pri: P0, status: done, area: 工作流, title: "审批计划不再清空步骤工具；多个步骤同时卡住时画面不乱；会话里能直接复制 Task ID", anchors: "studio: app.js proposalOverridesFromAssignments / renderTaskGuideRail / renderAgentActivityMessage, task-recovery-view.js, task-progress-float.js, styles/task-clarity.css; control-plane: agent-dag-runner.ts, dag-proposal-store.ts, agent-capability-resolver.ts", verify: "4 城薪资调研：审批后调研步骤带 web_search / web_fetch；工具缺失时第 1 次就停并说明原因，Retry 恢复 Agent 的联网工具；4 个步骤卡住时 Task 面板只有 1 个决定框，会话卡片默认折叠"}
  - {id: U-24, pri: P0, status: done, area: 工作区, title: "沙盒跨回复累积：上一份改动没审也能继续改，最后一次应用", anchors: "control-plane: conversation-coding-workspace.ts reopenForNextReply / finalizeConversationCodingTransaction, runtime/workspace-change-set.ts refreshSandboxChangeSet, app.ts 回合收尾与 apply/reject 路由; studio: task-guidance-model.js, task-status-vocabulary.js, workspace-review-view.js", verify: "连续两条回复各写一个文件、中间不应用：第二条不再报 workspace_review_pending，同一个 Change Set 里有两个文件，一次应用两个都落到工作目录；回复进行中 Apply / Reject 置灰并提示"}
  - {id: U-25, pri: P1, status: done, area: 视觉, title: "视觉风格 2：大面积留白、克制的色彩点缀、结构清晰、会话聚焦；面板和审阅保持工具密度", anchors: "studio: styles/theme-calm.css, ui-theme.js, index.html", verify: "新建任务、会话、改动审阅、多步骤卡住、Task 面板五个画面与原样式对比；localStorage my-mate.ui-theme=classic 时与原样式像素一致"}
  - {id: U-26, pri: P1, status: done, area: 设置, title: "设置做减法：Settings 独立，Advanced 从 9 个入口减到 5 个；测试留下的连接、Agent、工作流默认隐藏并可一键归档（不删除）；E2E 不再写进日常用的 Desktop", anchors: "studio: app.js (renderDesktopNav, renderSettingsPanel, renderTestDataPanel), test-fixture-model.js, styles/settings-surfaces.css, styles/theme-calm.css, scripts/desktop-e2e-endpoints.mjs; control-plane: POST /api/agents metadata", verify: "Settings 不再展开 Advanced；Advanced 只有 Agents / Workflows / Memory / Provider & Skills / System；System 下 Status / Activity 两页；测试数据隐藏后连接 3 个、Agent 2 个；归档后 17 个连接和 29 个 Agent 为 disabled、5 个工作流版本为 archived，记录总数不变"}
  - {id: U-27, pri: P0, status: done, area: 编排, title: "子 Agent 未完成时主 Agent 不再抢先收尾：DSML 工具调用不再出现在回复里；改写后重派的同一批任务算已修复；派发后主 Agent 本轮结束、不自动续跑；Control Plane 重启打断的 DAG 会自己接着跑；没人运行的排队任务显示 Resume Agents 而不是 Agents still running", anchors: "control-plane: provider-inline-tool-calls.ts, conversation-provider.ts (saveTurnSession, sameDelegatedBatchWork, inline repair), agent-dag-session-status.ts (carryDelegatedAgentDagLinks), desktop-startup-dags.ts, app.ts; studio: agent-dag-liveness-model.js, app.js (conversationCompletionPresentation, resumeTaskAgents)", verify: "medxv4 同样的派发：回复里没有 <｜｜DSML｜｜ …> 文本；完成契约为 satisfied；会话 metadata 保留 latest_delegated_agent_dag_id；主 Agent 只跑 3 轮、不再 8 次自动续跑；重启 2 小时内被打断的 DAG 自动继续；排队超过 90 秒无人运行时显示 Sub Agents are waiting to resume 和 Resume Agents 按钮"}
  - {id: U-28, pri: P0, status: done, area: 编排, title: "派发后主 Agent 只做简短交接：不再说“没预算了、回一句继续”，也不先写一份残缺报告；主 Agent 最终汇总不再被自己提示里的“官方数据 / URL”字样误判为缺证据；汇总真没通过时，把写好的汇总作为草稿显示在对话里，附 Retry final summary", anchors: "control-plane: conversation-provider.ts (delegationHandoffPrompt, completionContractForReply dagSynthesisTurn), conversation-tools.ts (DELEGATED_WORK_NEXT_STEP), app.ts (synthesizeAgentDagOutcome 草稿消息); studio: app.js (conversationCompletionPresentation, retry-task-summary)", verify: "派发后的那一轮系统提示是交接提示，不含 tool budget is exhausted；delegate_batch 返回 next_step；vvz53j 真实的汇总文字在修复后判定为 satisfied（修复前 incomplete）；汇总失败时父会话出现 orchestration_summary_draft 消息，错误信息是原因而不是汇总正文"}
  - {id: U-29, pri: P0, status: done, area: 检索, title: "网页搜索不再把离题结果当证据：结果标题要覆盖查询的多个关键词，只命中城市名或一个词都不沾的判为无关；中文查询先走 360 搜索（取 data-mdurl 真实网址），再 Bing、DuckDuckGo；连续失败的引擎暂时排到最后；所有引擎都离题时明确告诉 Agent 搜索已降级", anchors: "control-plane: web-capabilities.ts (hasUsableSearchResults, so360Provider, automaticSearchProviderOrder, provider health)", verify: "vkmdo4 / bat45r 那类 Bing 结果（上海市_百度百科、JEX 香烟、亲（汉语文字））判为无关；本机 97 条被记为 results 的 Bing 搜索回放后 94 条判为无关，9 组对题样本全部保留；中文查询第一个请求是 so.com；英文查询仍是 Bing → DuckDuckGo"}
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

### 复测截图（改动后）

同一套脚本（`apps/studio/scripts/uiux-review/`）在全新数据目录里重跑，截图放在同一个本机目录，文件名以 `after-` 开头。

| 编号 | 场景 | 文件 |
|---|---|---|
| A01 | 首次启动：只剩一个 Add Workspace 入口，没有用量卡片 | `after-01-first-launch.jpg` |
| A02 | Workspace 卡片占满宽度，悬停时才出现 + 和归档 | `after-02-workspace-hover.jpg` |
| A03 | 普通回复完成 | `after-03-simple-reply.jpg` |
| A04 | 首轮只提问：标题、侧栏都是 Waiting for your reply | `after-04-clarification-waiting-reply.jpg` |
| A05 | 执行方式菜单多了 Plan as a workflow | `after-05-execution-menu.jpg` |
| A06 | 选 Workflow 后，不带「工作流」字样也能出计划 | `after-06-workflow-route-plan.jpg` |
| A07 | 自然说法「用工作流并行调研……」：计划可审阅，读不懂的句子列在 Check these parts | `after-07-natural-phrasing-plan-note.jpg` |
| A08 | 确认计划：右下角提示，6 秒后自动消失 | `after-08-plan-approved-toast.jpg` |
| A09 | 完成 | `after-09-completed.jpg` |
| A10 | 模型服务持续 503：人话提示 + Retry this step / Stop here | `after-10-outage-gate.jpg` |
| A11 | 服务恢复后点 Retry this step，任务完成 | `after-11-outage-retried.jpg` |
| A12 | 1280×720 | `after-12-laptop-1280x720.jpg` |
| A13 | 1440×900 | `after-13-1440x900.jpg` |
| A14 | Inbox（未改，见 U-11） | `after-14-inbox.jpg` |
| A15 | Scheduled：一个 New schedule，侧栏只显示下次运行 | `after-15-scheduled.jpg` |
| A16 | 需要你决定：悬浮进度展开，关卡按钮在出错的步骤上（1440×900） | `F01-crm-gate-1440.png` |
| A17 | 同一状态收成一行：当前步骤 + 0/2 + Review decision（1280×720、1024×768） | `F03-crm-gate-collapsed-1280.png`、`F04-crm-gate-collapsed-1024.png` |
| A18 | 直接任务的主 Agent 清单：执行到第 2 步 | `F06-checklist-step2-1440.png` |
| A19 | 清单全部完成（收起 / 展开） | `F07-checklist-done-collapsed-1440.png`、`F08-checklist-done-expanded-1440.png` |
| A20 | 计划待审：收起时显示 Review plan，展开列出 4 步 | `F09-plan-review-pill-1440.png`、`F10-plan-review-expanded-1440.png` |
| A21 | 工作流执行中：两步并行 | `F12-workflow-running-pill-1440.png`、`F13-workflow-running-expanded-1440.png` |

---

## 8. 进展记录

- 2026-09-24 · U-01 · 新增 `apps/studio/src/task-status-vocabulary.js`：任务级状态只有 9 个词（New task / Ready / In progress / Waiting for your reply / Needs your decision / Paused / Completed / Failed / Cancelled）。`deriveTaskGuidance` 的结果统一映射到这套词；侧栏未打开的任务按原始状态映射，打开过的任务沿用页面算出的状态；标题徽章、NEXT STEP、rail、会话卡片、Agent 检查面板里的「Waiting for you / Awaiting confirmation / Files ready / Verification required / Review needed / Ready to review / Needs recovery」都改成这套词；步骤级用 `workflowStepStatusLabel`。后端在「首轮只回了澄清问题」时在完成契约和 Session 元数据里写 `awaiting_user_reply`，前端据此显示 Waiting for your reply。与工单原文的差别：状态集合放在 Studio 一个模块里，后端只补了事实字段，没有下发状态字段。· 截图 A04、A06、A10 · 测试 `uiux-146-p0.test.mjs`、`task-guidance-model.test.mjs`、`task-inventory-status-ui.test.mjs`
- 2026-09-24 · U-02 · `state.notice` 不再渲染成页面顶部的绿色横幅，改走反馈中心：自动判断 success / warn（`noticeTone`），success 6 秒后消失，warn 以上保留到手动关闭；在任务页发出的提示只在该任务下显示。提示文案去掉 Proposal / DAG 字样；阻塞提示如果后端返回的是中文，toast 用英文兜底（会话里仍保留后端原文）。· 截图 A08 · 测试 `uiux-146-p0.test.mjs`
- 2026-09-24 · U-03 · 新增 `apps/studio/src/styles/task-clarity.css`（最后加载）：标题一行省略、NEXT STEP 在运行/完成时收成一行、会话标题行改为右上角浮层、隐藏 Session ID 和消息计数、输入框随内容增高（最多 40% 视口）、只有回复进行中才显示状态行；修正浮层后 rail 网格多出的空行，输入框贴底。会话可视高度：1280×720 148→401px（56%）、1440×900 262→581px（65%）、1920×1080 442→761px（70%）、1024×768 148→449px（58%）；无嵌套滚动，发送按钮在四种视口都可见。· 截图 A12、A13
- 2026-09-24 · U-04 · ① 执行方式新增 `workflow`（Control Plane `task-execution-route.ts`、types、OpenAPI、关系库投影；Studio 菜单「Plan as a workflow」）：选中后本轮编排决策强制为 dynamic，系统提示要求先出可审阅计划，执行仍需用户确认。② `dag_propose` 授权额外接受「执行方式为 workflow」和「上一轮已持久化 requires_dag 的编排决策」，澄清后的追问不再因为 current_goal 里没有「工作流」字样被拒。③ 拓扑解析器读不懂的句子从 gap 改为 warning：计划保持可审阅，评审区列出「Check these parts of your request」；但如果句子要求并行而计划里没有任何并行步骤（或要求依赖而计划没有依赖），仍算缺口。评估器版本升到 `unread-topology-warning-v4`，旧版本判失败的计划确认时会重新校验。④ 「模型没有调用 dag_propose」改为不归咎模型的中英文文案；确认计划后的消息改为「Plan approved.」。验证：②③有单测；②的界面路径用 Workflow 执行方式跑通（A05、A06）；自然说法跑通（A07）。**未闭环**：追问「请分两路并行调研……」这条原始路径本次没有端到端复现——复测时 Auto 把追问判成了临时委派，没有暴露 `dag_propose`，复测 fixture 也不处理 `delegate_task`。· 测试 `conversation-dag-transition.test.ts`（2 条新用例）、`dag-intent-topology.test.ts`、`task-route-and-procedure-skill.test.ts`
- 2026-09-24 · U-05 · ① 节点层：模型服务中断且没有完成任何工具轮时，按 2s / 8s / 30s 自动重试，不消耗步骤的完成次数；三次后才进人工关卡。② 会话层：瞬时故障（HTTP 429/5xx、网络）的自动续跑改为 0.5s 起指数退避、上限 8s，阶段提示显示「Retrying in Ns」。③ 关卡文案改成人话，内部 issues 只留在事件里；关卡只列当下可用的选项（服务中断时只有 continue / stop），Studio 按关卡自带的选项渲染按钮：Retry this step / Use what's done / Stop here；等待自动重试的步骤显示 Retrying 和说明，不再显示成 Completed。验证：服务恢复后点 Retry this step 任务完成（A10、A11）。**未做**：「换模型重试」和「跳过这一步」两个操作；倒计时是渲染时的静态秒数，不是实时跳动；另外电路熔断打开时，节点层的前两次重试会直接失败，实际起作用的是最后一次。· 测试 `agent-dag-provider-block.test.ts`（2 条新用例）、`conversation-resume-backoff.test.ts`、`uiux-146-p0.test.mjs`
- 2026-09-24 · U-10 · Inbox 侧栏和区块标题去掉重复计数，顶栏 Refresh 降为次按钮；Scheduled 侧栏去掉 Refresh，只显示下次运行和已启用数，页内去掉第二个 New schedule；首次启动的空 Workspace 状态去掉按钮，只留一个 Add Workspace；新建任务的 + 挪到 Workspace 行上（悬停出现）。任务页其余的重复（标题/NEXT STEP/rail 三处 Needs your decision）没动。· 截图 A01、A15
- 2026-09-24 · U-12 · 清理了一批用户可见的内部词：Proposal ID、「Review and confirm the DAG proposal before starting the Agent DAG」、「Clarify … internal execution route」、「Regenerate the execution plan while preserving the explicit DAG requirements」、「verify the completion contract」、「Session ID copied」；执行中心按钮改为 Plan / Steps n/m（计划待审时不显示 0/1）。用词表和 e2e 文本断言没做。
- 2026-09-24 · U-14 · 发送后清空输入框，并忽略被替换掉的旧输入框补发的 change 事件（原先会把已发送的文字写回）；Esc 和点外部关闭执行方式弹层；输入法组合中按回车不发送。
- 2026-09-24 · U-19 · Workspace 卡片占满宽度、路径改为悬停提示、去掉横向滚动。
- 2026-09-24 · 结构 · 质量门禁不允许 `apps/studio/src/app.js` 增长、不允许在 `app.ts` 新增导出，所以新增逻辑放进独立模块：`task-status-vocabulary.js`（状态词、侧栏状态缓存）、`task-recovery-view.js`（恢复关卡、自动重试说明、计划提示）、`feedback-center-model.js`（notice 路由、toast 定时、界面语言兜底）、`styles/task-clarity.css`、Control Plane `conversation-resume-backoff.ts`。会话标题行里已隐藏的 Session ID 按钮从 DOM 里删掉（Task ID 在 ⋯ 菜单里复制）。改动后 app.js 1,392,020 字节，低于基线 1,392,117。
- 2026-09-24 · doc 130 · 用量卡片只在打开任务时显示（位置保留在侧栏，这是既有测试固定的产品决定）；「Workflow details5/5」拼接加空格；任务 ⋯ 菜单加 Copy Task ID。
- 2026-09-24 · 语言 · 保持英文界面，只统一用词。会话里的系统消息仍按用户输入的语言返回（中文输入得到中文说明），这是既有设计且有测试；toast 统一英文。整体中文化见 U-20。
- 2026-09-24 · 测试 · Studio `node scripts/test.mjs` 517/517；Control Plane `tsc --noEmit` 通过，全量结果见提交说明。改了断言的旧用例都是状态词变化（Waiting for you → Needs your decision 等），不是放宽校验。
- 2026-09-25 · U-03（返工） · 上一版只在「已完成」状态下量了会话高度；在「计划待审 / 需要你决定」时，顶部 NEXT STEP 卡片（含 4 步流程条）和会话里的 Workflow progress 条仍占掉约 40% 高度。本次改为：会话独占主列；NEXT STEP 移到右侧 Task 面板，作为第一个可折叠分区（需要你处理时默认展开，运行中/已完成时折叠成一行状态），下面依次是 Progress、Recent activity；会话里的 Workflow progress 条删除（与 Progress 重复）；面板关闭或窗口 ≤1150px 时，输入框上方出现一行动作条（标题 + 主操作 + Details），窄屏不再自动弹出覆盖会话的面板；步骤关卡的「Review decision」直接定位到该步骤的 Retry this step，而不是跳到 Inbox；Agent 结果预览把 Markdown 转成纯文本（原来直接显示「## 对比结论 | 维度 | …」）。实测（需要你决定的状态，1280×720 / 1440×900）：会话区 298→453px（41%→63%）、394→633px（44%→70%）；面板关闭时 1280×720 为 395px（含动作条）。新增逻辑在 `apps/studio/src/task-panel-view.js`，app.js 仍低于体积基线。· 测试 `task-panel-layout.test.mjs`（7 条）、`task-primary-path-simplification.test.mjs` 改为断言新布局
- 2026-09-25 · U-03 / U-22（第二次返工） · 反馈：右侧面板里的 Next step 仍会在需要决定时自动展开、挤占会话宽度，窄屏的动作条也占一行；另外直接执行的任务看不到拆解后的步骤。改为：① 进度悬浮在会话右上角（和会话工具同一行），不占版面。默认收成一行：当前步骤（并行时「标题 +1」）、n/m、需要处理时的主操作（Review decision / Review plan）和展开按钮；展开后是清单：已完成打勾划线、当前步骤高亮、其余编号，关卡按钮放在出问题的那一步上，底部 Details 打开 Task 面板。展开/收起记在本机，跨任务保留。② Task 面板不再自动打开（任何宽度），由悬浮进度承接决定；输入框上方的动作条删除；顶栏 Steps 按钮在悬浮进度出现时不再显示计数（原计数把 End 节点也算进去，与悬浮进度不一致）。③ 子任务：新增主 Agent 工具 `task_checklist_update`（T0、无需审批、每次提交完整清单，状态 pending / in_progress / completed，最多 20 项），清单存在 Session 元数据 `task_checklist`，同时写进运行中的 Session 对象，回合结束保存时不会被覆盖；Task guide 对直接任务改为投影清单（有工作流或委派时仍显示它们的节点）；世界状态带上清单，压缩上下文后模型仍知道进度；清单只对通用直接执行、改 Workspace、生成文件三类能力画像开放，查时间 / 查网页这类一次性请求不暴露；系统提示要求三步以上的工作先写清单、逐项勾选。Studio 在工具成功时刷新任务详情，清单实时更新。实测（需要你决定，面板关闭）：会话区 1280×720 453px（63%，宽 1012px）、1440×900 633px（70%，宽 1172px）、1024×768 501px（65%）；上一版在 1280×720 面板关闭时是 395px（含动作条）。**已知**：展开的清单宽 320px，会盖住右对齐的用户消息的一部分，所以默认收起；工作流的 End 节点不计入悬浮进度。· 截图 A16–A21 · 测试 Studio `task-progress-float.test.mjs`（6 条）、`task-panel-layout.test.mjs`、`task-workspace-rail-ui.test.mjs`；Control Plane `task-checklist.test.ts`（4 条）
- 2026-09-25 · U-23 · 反馈（4 城薪资调研，截图）：会话标题行的复制按钮没了；DAG 运行中画面很乱。定位：① 复制按钮是 U-03 删的。② 根因不在界面：Main Agent 出计划时没写步骤工具（表示沿用 Agent 自己的 web_search / web_fetch），Studio 审批时 `proposalOverridesFromAssignments` 给每个步骤都填了空的 toolsText，`buildDurableProposalAssignments` 把它当成用户改过，按「显式空列表」提交，4 个调研 Agent 一个工具都没有，各空跑 6 次后同时停下。9 月 24 日起的计划都中招（之前的计划都写明了工具）。③ 界面放大了它：每张停下的 Agent 卡片自动展开并贴出 2.5k–3.9k 字原始输出（含 JSON）；Task 面板每个步骤一个决定框、三个按钮各占一行；悬浮进度只写「广州」；同屏 11 处「Needs your decision」。修复：审批只把用户真正改过、或本来就写明的工具当显式列表；能力检查把「需要实时联网证据但工具列表里没有联网工具」算成阻塞缺口，未修好前不能 Approve；运行时这种步骤第 1 次就停（`missing_web_tools`），提示说清原因，Retry 时把该步骤 Agent 自己的联网工具加回任务权限上限（仍在 Agent 已发布的策略内，事件 `loop.decision.applied.restored_tools` 留痕），已经卡住的旧任务点 Retry 也能恢复；多个同类步骤同时停下时 Task 面板在流程图上方合并成一个框（列出步骤名，Retry all / Use what's done / Stop all 一次处理全部关卡），单步框按钮改短（Retry / Use what's done / Stop），面板够宽时一行、不够时两行；停下的 Agent 卡片默认折叠，只显示停下的原因，原始输出收在展开后的限高滚动框里；步骤级状态词改为 Waiting，任务级仍是 Needs your decision；悬浮进度写「广州 · … +3」，+3 不会被截断；会话顶部文字滚到悬浮条下面时淡出；会话工具里恢复复制 Task ID 的小图标（悬停显示完整 ID）。用用户这次任务的真实数据（只取这个任务的记录，不含密钥）在云端复现并对比：Agent 卡片 1,010–1,385px → 66px；流程图 1,442px → 607px；决定框 4 个 → 1 个；同屏「Needs your decision」11 → 3；在复现环境点 Retry all，4 个关卡依次提交，4 个任务的工具上限恢复为 web_search、web_fetch。· 测试 Studio `uiux-146-u23.test.mjs`（6 条）；Control Plane `agent-dag-web-tools.test.ts`（2 条）
- 2026-09-25 · U-24 · 反馈（会话 sess_20260925T105520286Z_000_c97iqg，汇丰 / 渣打薪资调研）：状态总提示要先处理改动，而用户的预期是 My Mate 在沙盒里接着做，做完再一次应用到工作区。定位：每条写了文件的回复结束时都会把沙盒打包成待审 Change Set，任务状态变成「需要你决定」；在应用或驳回之前，下一条回复的任何写入都会被 `reusableTransaction` 以 `workspace_review_pending` 拒绝（只能搜索、读文件）。这个会话里用户应用了 3 次，第 4 条回复要写入「第二轮补充证据」时被拒，证据只留在了对话里。修复：① 下一条回复遇到仍待审（或上次应用失败）的 Change Set 时，重新打开同一个沙盒接着改，Task 的改动在一个沙盒、一个 Change Set 里累积，基线仍是创建沙盒时的工作目录快照；沙盒事务里已完成的幂等记录清掉，未决的保留。② 回复结束时刷新同一个 Change Set（`refreshSandboxChangeSet`），变更列表是到当时为止的全部改动；回复被中断也会刷新它（不会新开半成品的审阅）；沙盒里改动被撤光时自动关闭这份 Change Set。③ 回复还在改这份 Change Set 时，apply / reject 路由返回 409 `workspace_change_set_updating`，Studio 的审阅界面把两个按钮置灰，并提示「My Mate is still working on these files」。④ 已驳回的不接续；工作区授权变了、沙盒不在或 Change Set 被符号链接阻塞时维持原规则（先处理）。⑤ 状态：有待应用的沙盒改动时任务显示「Changes ready to apply」（info），说明可以继续让 My Mate 改、满意后一次应用；侧栏里未打开的任务同样显示；回复里的提示改为「已更新隔离工作区里的同一份改动（共 N 个文件）……你可以继续让我改，满意后在 Inbox 审阅并一次应用」。**已知**：会话层的动作记录按幂等键去重，模型在后一条回复里复用前一条的幂等键时，这次写入会按重放处理（原来就有，这次没改）。· 测试 Control Plane `conversation-coding-carry-over.test.ts`（5 条，含一条走完整 HTTP 回合）；Studio `uiux-146-u24.test.mjs`（2 条）
- 2026-09-25 · U-25 · 按评估选定的风格 2 做了一版主题（`styles/theme-calm.css`，最后加载，不动 styles.css）。规则：① 中性色撑版面——白色工作区、浅灰侧栏（#f6f6f7）、细边框（#e6e6ea / #efeff2），只有浮起的表面（输入框、悬浮进度、弹窗）用一层柔和阴影；② 主操作是墨色（#18181b）胶囊按钮，蓝色（#2f6bff）只留给焦点、选中页签、链接和进度；③ 状态只用小圆点或短的浅色标签，琥珀色只出现在真正要你处理的地方，待应用的改动改用浅蓝；④ 字重只用 400 / 500 / 600，大标题略收字距；圆角 10（控件）/ 14（面板）/ 20（输入框），胶囊 999。各画面：新建任务居中，问候上方一个蓝色圆点，建议入口是胶囊；会话限宽 760px，用户消息是浅灰气泡，表格细线圆角；输入框是一张大卡片，发送键是墨色圆钮；侧栏选中项是白色浮起卡片；Task 面板保持紧凑，节点白底细边框，不再整块着色。字体优先 Inter，Windows 上回落到 Segoe UI Variable / 微软雅黑 UI。`ui-theme.js`（首屏前执行的普通脚本，符合 CSP）默认启用；`localStorage["my-mate.ui-theme"] = "classic"` 回到原样式，实测与原截图像素一致。· 测试 Studio `uiux-146-u25-theme.test.mjs`（2 条）
- 2026-09-25 · U-26 · 反馈：设置项要跟着换风格，而且内容太多、要做减法。定位：① 点 Settings 会把 Advanced 整组 9 个入口展开（settings 被放进了 SYSTEM_NAV_IDS）；② 同一个“模型是否可用”在 Settings 出现三次（页头 Run setup、卡片里的 Manage model、侧栏 Readiness 卡片）；③ Provider & Skills 和 Runtime dashboard 右侧挂着旧 Mission 工作台的 Mission Inspector / Workspace Feed，页头是 Runtime Summary / Sync Missions，标题叫 Registry Workspace；④ 多人部署才用的 API Token、成员角色、Security Audit 和开发者用的 Governance 提案表单、Legacy Skill Registry、Memory 指标直接铺在页面上；⑤ 本机数据里 20 个模型连接有 17 个、31 个 Agent 有 29 个、工作流库里全部 4 个是 E2E / 韧性测试留下的——`desktop-conversation-resilience-e2e.mjs` 和 `desktop-workflow-e2e.mjs` 默认连 6372 端口，也就是日常用的 Desktop；⑥ 三个在两套主题下都坏的布局：全局 `input { width: 100% }` 把复选框撑成 200px，Memory 三个筛选框各占一行，Agent 列表的 BLOCKED 说明被挤成约 48px 宽。改法：Settings 单独成页、不再点亮任何页签；Advanced 平铺 5 项（Agents、Workflows＝库＋编辑器、Memory、Provider & Skills、System＝状态＋活动），去掉 Legacy records 入口（命令面板里仍能打开）；设置和 Advanced 页的侧栏摘要全部去掉；Settings 只保留卡片里的 Manage model；Provider & Skills 去掉右栏和旧页头按钮，页签只剩 Connections / MCP / Skills，Governance 挪到 System 的折叠区；System 页顶部 Status / Activity 切换，Team and security、Change governance、Runtime diagnostics 默认折叠；Memory 指标和漏斗收进 Memory diagnostics；工作流卡片去掉每张都有的 WORKFLOW 小标题，加 Edit 和页头 New workflow。测试数据：`test-fixture-model.js` 按 metadata.test_fixture / deterministic_mock、E2E 脚本的 ID 前缀和工作流 ID 模式识别，列表、选择器、计数默认不含它们，页面上有“N test … hidden. Show”；System > Test data 两步归档：连接和 Agent 走现有的 disable 接口（都能再启用），工作流走 archive，不调用任何删除接口，重复执行不做任何改动。E2E：两个脚本遇到 6372 且没有 `MY_MATE_E2E_ALLOW_PRIMARY_DESKTOP=1` 时直接报错并说明怎么起隔离 Desktop；韧性脚本创建的 Agent 带 `metadata.test_fixture`，为此 POST /api/agents 开始保存定义级 metadata（OpenAPI 同步）。样式：新文件 `styles/settings-surfaces.css`（两套主题都加载）放布局修复；`theme-calm.css` 补 Settings、设置弹窗、下拉框、页签、分段按钮、Agent 列表等。复现：云端用本机的配置副本（不含密钥）实跑归档，51 条记录状态改变、记录总数不变、真实的 3 个连接和 2 个 Agent 未动。· 测试 Studio `uiux-146-u26-settings.test.mjs`（7 条）；Control Plane `agent-fixture-metadata.test.ts`（1 条）
- 2026-09-26 · U-27 · 反馈：会话 sess_20260926T023357246Z_000_medxv4 里子 Agent 还没做完，主 Agent 就给了结论，回复里夹着一段 `<｜｜DSML｜｜ calls>… dag_status …` 文本，结尾是 “Main response interrupted; Agents still running … 1 unresolved tool action failure”。按本机数据复盘（只读副本，不含密钥）：① 02:34:41 第一次 delegate_batch 因为汇总节点角色填错（reviewer 对 specialist Agent）被拒；02:34:51 修正后重派成功，建了 DAG agent_dag_cf856234（3 个任务＋汇总），但顺手把 B 组改名“九市调查与全国代表性数据”→“九市调查与全国实测数据”、汇总目标也改了措辞，原来的匹配要求逐字一致，于是第一次失败一直算“未解决”，完成契约为 incomplete；② 派发后下一轮按设计关掉了工具，DeepSeek（deepseek-flash）就把工具调用用它自己的 DSML 标记写进了正文，原样显示给用户；③ 本来“会话有未完成的 DAG 就不自动续跑”的保护没生效：delegate_batch 把 DAG 写到了存储里的 Session，但这一轮手里拿的是开头读到的旧 Session，`finalizeContextEngineTurn` 保存时把 DAG 链接整段覆盖掉了，于是 8 次自动续跑、44 条消息里反复出报告（如果契约是 satisfied，还会被当作直接对话误标为完成）；④ 02:35:59 Control Plane 重启，02:37:32 恢复把节点放回队列、DAG 置为 ready，但 Desktop 启动时会跳过所有已存在的 DAG，于是再没人跑它，界面却一直写着 Agents still running。改法：① 新模块 `provider-inline-tool-calls.ts` 识别 DSML（全角/半角竖线、单双竖线、calls / function_calls / tool_calls、string="true|false" 参数、未闭合的块），流式输出时先扣住标记不显示；开着工具就转成真正的工具调用，工具关着或标记读不懂就不结束本轮，最多两次要求改用纯文字；派发之后仍然只有标记，就用固定的交接说明（中文/英文按用户语言）代替空回复；子 Agent 走同一条路径，一并覆盖。② `sameDelegatedBatchWork`：批次名或目标一致、任务数一致、每个任务 Agent 不变且名称相似度 ≥0.6、汇总 Agent 不变且名称和目标相似度 ≥0.6，就算同一批工作（medxv4 实测 1.0 / 0.72 / 1.0，汇总目标 0.865；换成无关目标只有 0.2）；只适用于派发前的校验失败（角色不匹配、参数无效），已经跑起来的失败不算；少一个任务、换 Agent、换汇总目标仍然未解决，原有的 5 个变体测试不变。③ provider 循环里所有 Session 保存改走 `saveTurnSession`，先用 `carryDelegatedAgentDagLinks` 把存储里的 DAG 链接（latest / latest_delegated / 未结束的 active 列表，以及它们意味着的 running 状态）并回手里这份再存；app.ts 回合结束前的三处保存也同样处理。④ `desktop-startup-dags.ts`：启动时只跳过真正的历史 DAG；2 小时内还在 running / ready 的最多 5 个（最新优先）照常由 supervisor 接着跑。⑤ Studio `agent-dag-liveness-model.js`：有节点在 running / accepted 才算“Agents still running”；全部排队、90 秒没有动静就显示 “Sub Agents are waiting to resume”，附 Resume Agents 按钮（POST /api/agent-dags/:id/run，再刷新任务）。medxv4 本身：DAG 早于 2 小时窗口，更新后在会话里点 Resume Agents，或让主 Agent “继续运行这个 DAG”即可接着跑。· 测试 Control Plane `dag-handoff-u27.test.ts`（13 条，含 app 级复现：未修复时主 Agent 被续跑 8 次）、`app-agent-turn-boundary.test.ts` 新增 1 条（未修复时失败）；Studio `agent-dag-liveness-model.test.mjs`（4 条）、`conversation-timeline-ui.test.mjs` 新增 1 条
- 2026-09-26 · U-28 · 反馈：会话 sess_20260926T054806004Z_000_vvz53j 里主 Agent 派出 3 个调研子 Agent 后停了，说“DAG 还挂在 queued……我没预算取结果了，你回一句「继续」”，可子 Agent 还在跑。复盘（本机只读数据）：U-27 的修复在这个会话里都生效了——没有 DSML、DAG 链接保住、没有自动续跑、05:49:57 后 Control Plane 进程退出一次，05:52:34 汇总节点自己接着跑完，05:53:03 DAG 完成。真正的问题有两个：① 派发成功后下一轮关掉工具，用的却是“工具预算已用完，现在给出完整最终答案”的提示，于是主 Agent 以为自己没预算，拿自己零散抓到的数据写了一份报告（估算中位数约 103 cm，子 Agent 从国标原文取到的是 104.9 cm），还让用户回“继续”；它也不知道结果会自动回来。② 05:53:19 主 Agent 的最终汇总其实已经写好（3421 字，表 A.3 / B.3 和 WHO 简表都在），却被判为 incomplete：汇总这一轮把整段汇总提示（121k 字，里面引用了子 Agent 结果中的“官方数据”“URL”）当作用户请求，命中了“要官方原表就必须本轮抓到表格证据”的规则，而汇总这一轮按设计不调用工具，永远过不了；写好的汇总只被存成了错误信息，对话里什么也没出现，会话停在 Retry the Main Agent final summary。改法：① 新增 `delegationHandoffPrompt`：派发后的那一轮用它代替工具预算提示，说明子 Agent 由 Control Plane 运行、完成后主 Agent 汇总会自动发到对话里，只写几句交接（派了什么、各自负责什么、结果随后送达），不报结论、不给数字或估算、不说预算用完、不说卡在 queued、不让用户回继续；这一轮也不再叠加网页检索收尾提示。delegate_batch / delegate_task 的返回里加 `next_step`，同样说明结果会自动回来、不要轮询。② `completionContractForReply` 对 `orchestration_reduce` 的汇总会话不再套用网页证据 / 官方原表规则——证据在节点结果里，每个节点自己的契约已经检查过；其余检查（结束原因、未完成进度、澄清等）照旧。用 vvz53j 真实的汇总文字回放：修复前 incomplete，修复后 satisfied。③ 汇总仍然没通过时，错误信息改为判定原因，写好的汇总作为 `orchestration_summary_draft` 消息发到父会话（带 incomplete 契约和原因），Studio 显示 “Final summary not verified” 和 Retry final summary 按钮（POST /api/agent-dags/:id/aggregate，只重写汇总，不重跑子 Agent）；草稿不算正式汇总，不影响汇总完成的判定。vvz53j 本身：更新后在 Advanced → Agents 的 Workflow activity 里选这个 DAG 点 Retry final summary 即可拿到汇总。· 测试 Control Plane `dag-handoff-u28.test.ts`（3 条）；Studio `conversation-timeline-ui.test.mjs` 新增 1 条
- 2026-09-27 · U-29 · 反馈：sess_20260927T082556307Z_000_bat45r（四城学前教育投入、绘本、育儿 App）和前一天的 vkmdo4（四城程序员薪资）里，子 Agent 搜了但拿不到任何可用资料，怀疑 web search 工具有问题。复盘（本机只读数据）：内置搜索没有配置搜索 API，默认直接抓 Bing 网页、失败再换 DuckDuckGo。在这台机器的网络上，Bing（自动跳到 cn.bing.com）对研究类查询几乎只按第一个词返回泛页面——“上海 程序员 薪资 2025 报告”返回上海市百科和政府网，“亲宝宝 宝宝树 妈妈网 用户量”返回“亲”字的字典解释，“广州 程序员 薪资”返回电子烟页面；在内置浏览器里直接打开 Bing 也是同样结果，英文查询同样如此。DuckDuckGo 一直返回人机验证页。我们的相关性检查只要任一结果带任一个查询词就放行，一个词都不沾的中文结果也被当成“可能是跨语言来源”放行，于是这些页面都以 search_status=results 交给了 Agent，检索额度耗在改写查询上。反证：同一台机器上 Control Plane 抓 360 搜索页得到的是对题结果（如“广州公办幼儿园保教费每人每月 823 元”），浏览器里 360 的每条结果都带真实网址 data-mdurl；搜狗几次后要求验证码；百度页面能打开但抽不出结果。改法：① 相关性按结果标题判断：一两个词的查询要命中一个，更长的查询标题合计要命中至少两个、约三分之一的关键词；只在摘要里重合不算（百科和门户的摘要几乎什么都提）；拉丁词按整词匹配（“of” 不再匹配 “software”）；零重合只在“中文查询、过半结果是另一种文字”时接受，保留中文查询找英文权威源的原有测试。② 新增 360 搜索（so360），只取带 data-mdurl 的自然结果，跳过 360 自己的视频、图片卡片；识别“访问异常页面”验证码页。③ 自动模式：配了 Brave / Tavily 仍然优先；否则中文查询按 360 → Bing → DuckDuckGo，其他查询按 Bing → DuckDuckGo → 360；一个引擎连续 3 次离题或不可用，10 分钟内排到最后。④ 所有引擎都离题或不可用时，返回的提示明确说搜索已降级、改写查询通常无效，应直接 web_fetch 已知的权威网址或如实说明缺口。回放：本机 97 条被记为 results 的 Bing 搜索，新规则判 94 条为无关（剩下 3 条是 QuestMobile 官网、日文 AI 页、NiceCat 这类边缘情况），9 组对题样本（360、百度、WHO 英文源等）全部保留。千帆这类需要密钥的搜索服务按你的意见不进核心，以后做成插件（web_search 本身就是内置插件 web.core 注册的工具）。· 测试 Control Plane `web-search-u29.test.ts`（5 条）
- 2026-09-27 · Doc 150 P1–P4 · 网页来源登记、DAG 来源交接、引用校验、页内查找与域名限制已落地；来源按根任务连续分配 S1/S2、同 canonical URL + digest 去重，子 Agent 共享根来源表，来源 API 与 OpenAPI 路由同步，引用未知标签/未登记 URL 形成服务端检查结果，P4 对 live_verified 节点沿用引用门禁。新增 web-source-store.test.ts 覆盖登记、去重、可用性、引用解析和子任务共享；12 条网页/DAG 回归用例通过。实现提交 337edd9、4e564cc、2bb04d2、b71a4e8。
