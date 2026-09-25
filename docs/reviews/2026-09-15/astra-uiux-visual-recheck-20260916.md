# UI 视觉、设置导航与无障碍独立复核

> 后续修正：本文记录原始源码快照和行号。文末所述独立原型窄屏设置入口缺失已修复，主审在 390×844 打开设置、320×720 检查入口；原型新指纹为 `61990079972c62724bf94dcaa63c97fba50afc9ee50e19429fa87728ba7adf69`。这不表示产品导航或其余视觉问题已修复。

日期：2026-09-16。结论：当前源码仍有五项值得优先修复的问题；最直接的视觉收益来自提高归属信息的字号/对比度、合并模型连接入口、减少默认展开的执行选项。Workflow 初始聚焦仍有竞争风险。没有足够新增真实窗口证据调整此前体验评分。

本轮先阅读 `uiux-current-review-20260916.md`、`astra-uiux-review-20260916.md` 和 `show-me-uiux-direction.html`，再追踪当前 App 到独立 view 的调用。仅增加本报告，未修改产品源码、用户数据或 Provider，未控制桌面或启动/停止服务。下列“证据”是源码/纯函数渲染事实，“验收”是尚须在产品窗口完成的操作；原型不算产品验收。

## 1. P1：Workflow 首次异步聚焦仍可能落到被覆盖的面板

**证据：** [app.js:10567](C:/project/my-mate/apps/studio/src/app.js:10567) 的 `focusInspection` 安排零延迟 timer，回调直接查找 Workflow 关闭按钮并聚焦，没有核对当前任务、DAG 或顶层面板。相比之下，[app.js:14168](C:/project/my-mate/apps/studio/src/app.js:14168) 的重绘焦点恢复已经检查 DAG 和 `activeStudioModal()`。当前确有 Tab 约束和 Escape 关闭：[app.js:26399](C:/project/my-mate/apps/studio/src/app.js:26399)。这不是“完全没有焦点管理”，而是首次入口绕过了已有保护。竞争发生条件是 timer 执行前面板层级/任务已改变；本轮没有实际窗口复现。

**用户影响：** 嵌套打开 Agent 或其他面板时，键盘焦点可能突然回到下层 Workflow，用户看见的面板与按键作用对象不同。

**最小改动：** 在安排 timer 时捕获任务与 DAG 身份，执行时确认仍是同一检查器且处于顶层，再聚焦；复用已有顶层判定，不增加另一套焦点管理器。

**验收：** 在真实窗口打开 Workflow 后快速打开 Agent；让重绘和首次 timer 都发生，焦点仍在最上层。Tab/Shift-Tab 不进入背景，Escape 每次只关闭一层；关闭 Workflow 后回到同任务的逻辑触发按钮。切换任务后旧 timer 不得抢焦点。另核对 `activeStudioModal()` 的 DOM 顺序与实际 z-index 一致。

## 2. P2：关键归属信息过小，并且存在可计算的低对比

**证据：** 新任务实际模板 [app.js:22026](C:/project/my-mate/apps/studio/src/app.js:22026) 使用 `.task-start-ownership-summary`。[styles.css:2556](C:/project/my-mate/apps/studio/src/styles.css:2556) 把该行设为 11px，[styles.css:2566](C:/project/my-mate/apps/studio/src/styles.css:2566) 将其中标签设为 `#98a2b3`，容器白底来自 [styles.css:2516](C:/project/my-mate/apps/studio/src/styles.css:2516)。按 WCAG sRGB 相对亮度公式，白底对比度为 **2.575:1**，低于普通文本 4.5:1。11px 是行的父级字号，不将未显式设字号的 `<small>` 误报为精确 11px。侧栏目录路径明确是 10px：[styles.css:11373](C:/project/my-mate/apps/studio/src/styles.css:11373)。后者颜色不同，不混用前述对比度结论。

**用户影响：** 用户在发起任务前需要确认工作区、模型和执行方式，这些信息却比页面留白和装饰弱得多；高分辨率与低视力用户更难读清目录归属。

**最小改动：** 归属及路径辅助文字明确设为 12–13px，复用现有 `--color-text-muted: #475569`，白底对比度约 7.578:1；正文保持 14–16px。先改这些真实入口，不做全站样式重写。

**验收：** 实际窗口检查 computed style 与真实背景；100%/125%/150% 缩放均能读清归属。普通文本至少 4.5:1；长路径有可获得的完整文本，缩放或窄窗口不遮住模型、执行方式与发送动作。字号门槛是本项目设计建议，不声称 WCAG 强制最小 12px。

## 3. P2：设置入口埋在 Advanced，同一个阻塞又给出两个不同去向

**证据：** [app.js:16059](C:/project/my-mate/apps/studio/src/app.js:16059) 把 Settings、Provider & Skills、System details 并列放入 System；[app.js:16096](C:/project/my-mate/apps/studio/src/app.js:16096) 仅在 Advanced 选中时显示这些分组。默认任务页通过全局导航到 Settings 至少需先选 Advanced、再选 Settings；System 是可见分组，不是额外一次点击。无可用模型时，[app.js:21975](C:/project/my-mate/apps/studio/src/app.js:21975) 与 [app.js:22032](C:/project/my-mate/apps/studio/src/app.js:22032) 同时生成 secondary 权重的 “Set up model” 与 “Open Settings”。前者在 [app.js:24696](C:/project/my-mate/apps/studio/src/app.js:24696) 切到 Settings，后者在 [app.js:25553](C:/project/my-mate/apps/studio/src/app.js:25553) 打开 model setup；它们确实不是同一行为。此时 primary 启动按钮被禁用（[app.js:22024](C:/project/my-mate/apps/studio/src/app.js:22024)）。

**用户影响：** 首次用户不知道哪个配置入口能解除当前阻塞；回头维护模型连接时又必须到“高级”里找常规设置。按钮样式没有表达当前必须先完成的动作。

**最小改动：** 固定一个始终可见的 Settings 入口，复用原导航；无模型时保留唯一“连接模型”主动作并直接进入同一个连接流程。已验证但禁用时同样只显示一个“启用连接”。无需先重建整个设置系统。

**验收：** 无连接、连接加载中、已验证但禁用、已有可用连接四态分别核对可见动作；每个可解决的阻塞只给一个明确主动作。设置返回后草稿和工作区保留。主设置入口在窄窗口仍可发现，旧 deep link 继续可用。

## 4. P2：执行选择与归属摘要会互相矛盾

**证据：** [app.js:22028](C:/project/my-mate/apps/studio/src/app.js:22028) 固定输出 `Agent / Automatic routing`，与选择无关；真正的选择器来自 [task-composer-view.js:56](C:/project/my-mate/apps/studio/src/task-composer-view.js:56) 的 route model。本轮直接导入并调用这个实际 view，以 `executionRouteMode: 'direct'` 渲染，输出 `Execution mode: Main Agent only`。因此不是 regex 命中旧注释所造成的假差异。同一摘要 [app.js:22029](C:/project/my-mate/apps/studio/src/app.js:22029) 写 Model，但 model picker 的真实说明是 “Main Agent replies only”。

**用户影响：** 用户选择“仅主 Agent”后，页面另一处仍声明自动路由；“Agent”标签实际描述的是执行策略，用户也可能把主模型理解为所有子 Agent 的模型。

**最小改动：** 从同一个 route model 生成选择器与摘要，把摘要标签改为“执行方式”；Model 改为“主模型”。如果确有主 Agent 身份可展示，再独立显示真实名称。

**验收：** auto、direct、指定 Workflow 三种选择逐一核对，选择器、摘要、创建后的持久绑定表达一致；子 Agent 使用不同模型时，主模型文案不得承诺全局统一。测试断言实际 view 输出/DOM，不断言源码包含某个字符串。

## 5. P2：Advanced Workflows 只是标题，仍把所有选项一起展开

**证据：** [task-composer-view.js:31](C:/project/my-mate/apps/studio/src/task-composer-view.js:31) 使用普通 `<div><span>Advanced: published Workflows</span>` 后直接输出所有 Workflow 按钮；没有折叠结构。实际 view 以六个已发布 Workflow fixture 渲染时输出六个 `data-mode="template"` 按钮，并保留该普通 div 分组；超过五个时新增搜索框仍不等于渐进展开。现有首选项已是 Automatic / Main Agent only，旧“DAG 是主入口”的批评应撤回。

**用户影响：** 用户为确认默认执行策略打开一次选择器，就要同时扫描模板、版本、步骤数和搜索框；较多模板会削弱两项常用选择的视觉层级。

**最小改动：** 用原生 `<details>` 把已发布 Workflow 列表与搜索一起收进“高级：工作流”；默认先展示两项基本方式，当前选中的模板仍在外层摘要明确显示。无需新增导航组件或依赖。

**验收：** 0/1/6/很多模板分别渲染；首次打开只突出两项基本方式，高级区能用键盘展开、搜索和选择；已有模板选择不会被静默重置。检查窄窗口滚动和关闭后返回焦点。

## 原型方向评价与证据边界

原型在桌面方向上解决了主要表达问题：常驻设置入口（[HTML:35](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html:35)）、较深的辅助色与 12–15px 常用字号（[HTML:8](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html:8)）、状态卡的主要动作与技术详情折叠、执行期审批不倒退到计划阶段（[HTML:58](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html:58)），以及真正的高级 Workflow `<details>`（[HTML:95](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html:95)）。这些是可采纳的设计示例。

但不能直接当完整实现模板：`max-width:700px` 时 [HTML:19](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html:19) 隐藏了整个 `.sidebar-foot`，唯一设置入口也随之消失；必须增加窄窗口替代入口。原型所有任务/模型/恢复状态均为示例，无法验证真实绑定、后端恢复范围、最终文件或产品焦点竞争。本轮仅检查其源码，没有新增原型浏览器验收。

已撤回/不重复的旧结论：当前 Workflow 有 `aria-labelledby`（[task-activity-view.js:196](C:/project/my-mate/apps/studio/src/task-activity-view.js:196)）；全局 focus-visible 与 reduced-motion 已存在（[styles.css:209](C:/project/my-mate/apps/studio/src/styles.css:209)、[styles.css:234](C:/project/my-mate/apps/studio/src/styles.css:234)）；活动过滤 tabs 已有 roving tabindex/tabpanel 关联。是否完整满足真实键盘交互仍须产品窗口验证。

App 的执行入口在 [app.js:12943](C:/project/my-mate/apps/studio/src/app.js:12943) 委托 `task-composer-view.js`；紧邻注释仍含旧 `DAG execution: Auto` markup。本轮以真实模块渲染确认新标签存在、旧标签不存在，不把注释或源码 regex 命中当作界面事实。

## 本轮验证记录

- 只读追踪实际导航、初始/重绘焦点、模板委托与样式选择器。
- Node 直接渲染实际 composer view：direct 标签为 Main Agent only；旧 DAG 标签不在输出；六个 Workflow 按钮默认全部输出；高级分组为普通 div。
- Node 独立计算白底文本对比：`#98a2b3` = 2.575:1，`#475569` = 7.578:1。不是整站自动可访问性审计。
- 未执行产品 E2E，未宣称本轮五项已复现或已修复。已有工作树包含大量未提交修改，报告只针对以下读取时点。

| 文件 | SHA-256 |
|---|---|
| apps/studio/src/app.js | B10B5E2C15A4F442A0D38A4AC181FF1C777A09C152EFC9195239230CACE0A73C |
| apps/studio/src/styles.css | 59631A8A11740EA402557FADD15CE043AAC592AFA05C5A233187E0B5C2DE823C |
| apps/studio/src/task-composer-view.js | F26E07DFDF17DE1D1EB2F1366C704F1370A5549AF61F193ED3538527C5B29F23 |
| apps/studio/src/task-activity-view.js | 40CC6B972F9334E64509341F01B4D702E2942F1C919DC087F1DB57F9AD572622 |
| docs/reviews/2026-09-15/show-me-uiux-direction.html | E972E44FC126096E5D1CF8646DA04A114F88E49324690D2072965F4755958568 |
