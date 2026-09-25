# My Mate 当前 UI/UX 评审与落地方案

日期：2026-09-16。范围：当前未提交工作树、packaged-v5/v6-pre-final/v8-upgrade 真实 Electron 窗口、Windows 原生文件夹选择与实际任务输入发送、主 Tasks 渲染链及独立交互原型。结合两位 GPT-6 Astra 的独立复核、初始 8 个缺陷复现场景与连续性修复后的 13 个源码函数场景。下文区分缺陷发现时点、当前源码修复和最终包验收；v8 的 app.js 指纹为 `9402f597`，后续 Skills 前端修复尚未包含在该包中。

## 结论

**当前体验基线暂评 5.9/10。应先修复任务连续性和失败反馈，再整理状态、导航与视觉。** 草稿、等待队列、创建失败和异步切换已找到具体缺陷并进入修复复验；用户的不信任有行为层面的原因。用户仍需理解过多内部编排，才能判断任务有没有启动、正在等谁、结果在哪里、下一步怎么做。

最新进展：Terra 已实现按任务保存输入、稳定队列请求身份、旧请求归属保护、创建失败恢复和断线重试出口；Astra 对连续性验收 `app.js` 的 `9402f597` 快照独立检查了 13 个场景，continuity/controller 定向测试 14/14 通过。已验证后台持久队列发现、`recovery_required` 专门提示及不自动重发保护。恢复发现范围限于当前工作区、已验证库存中的 session；草稿和 File 对象仅在页面内存中保留，不能承诺刷新恢复。后端双进程真实 WebSocket + loopback Provider 测试确认同一请求调用 1 次，但这仍不是完整 Electron 业务链验收。

最终包实测发现 v6 关系型主存储升级至 v7 时缺少新增回执表的启动迁移，被兼容门禁拦截。已修复启动顺序，v8 在同一个 v6 隔离 profile 成功启动并新增 conversation:0023；两条合成 Provider 全行摘要、五个 cutover 的 phase/watermark 均未改变，未清库或 reseed。该 profile 升级前没有任务，因此实际升级证据不证明历史任务保留；该项另有定向 fixture 测试。所有体验评分维持基线，不因部分源码通过而提前上调。

**最新原生操作发现：** 在 v8 输入并发送需求，任务 `sess_20260916T050052017Z_000_vss1yh` 已创建且真实绑定 project-a；但同一窗口顶部显示 Completed，侧栏显示 Clarifying。需求要求生成并行调研方案，本次仅获得 deterministic fixture 的普通完成回复，未生成 Proposal/DAG；不能算 DAG E2E 通过。回复被标记 Local response，而持久 text 消息标记 response_source=provider，独立复核已确认展示链丢失了来源信息。证据见 [原生发送记录](C:/project/my-mate/tmp/desktop-harness-acceptance/final-0916/native-manual-send-observation.json)。这两种状态/来源冲突应纳入可信状态工作包，先解决用户对“是否执行、是否完成”的判断。

独立复核已定位三个原因：自然语言“two independent branches and synthesize”被执行策略判为 direct，工具投影没有开放 dag_propose；终态仅局部重绘任务正文/标题，侧栏保留旧状态 DOM；相同回复去重时后来的 narrative 覆盖含 Provider 来源的 text，缺失来源又默认推断为 local。这里分别需要修复意图到执行的决策、终态 UI 同步和消息来源合并，不能只改文案。退出条件是普通问答不产生假 Workflow，明确多分支汇总请求能给可审阅方案；无手动刷新时各位置状态一致；来源缺失显示未知而非断言本地生成。

自然语言入口的具体证据、边界及负例见 [DAG 意图诊断](C:/project/my-mate/docs/reviews/2026-09-15/native-dag-intent-review-0916.md)。建议将并行分支、汇总依赖和确认要求形成明确的执行意图，避免通过不断增加孤立关键词决定是否开放编排能力；否定执行、只是讨论并行概念和含糊目标都应单独验收。

评分沿用 [Astra 独立源码评审](C:/project/my-mate/docs/reviews/2026-09-15/astra-uiux-review-20260916.md) 的主观启发式基线。缺少用户样本、任务成功率和同条件竞品 UX benchmark，不能当作测量结果，也没有校准过的误差范围。部分代码已修改，但最终包用户路径没有充分验证，因此不提高评分，也不给竞品编造数值评分。

主审核对了源码、真实 Electron 新任务窗口与可访问性树；Terra 补充 [当前主渲染路径复核](C:/project/my-mate/docs/reviews/2026-09-15/uiux-primary-path-current-20260916.md)。[可交互界面方案](C:/project/my-mate/docs/reviews/2026-09-15/show-me-uiux-direction.html) 是独立设计原型，使用示例数据，不连接模型或运行服务，不代表产品已改版。

新增的 [Astra 使用路径复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-uiux-flow-recheck-20260916.md) 和 [Astra 视觉与导航复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-uiux-visual-recheck-20260916.md) 均检查实际调用链及真实模块渲染，避免把旧 markup 注释当界面事实。主审在修复前快照复跑 [行为复现脚本](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/flow-probe.mjs) 通过；这里的“通过”表示成功重现缺陷，**不是修复通过或产品 E2E 通过**。

| 维度 | 暂评分 /10 | 判断 |
|---|---:|---|
| 可发现性 | 5.5 | 新任务可发现；模型、能力与运行配置仍在 Advanced 内 |
| 认知负荷 | 5.0 | Agent、DAG、Workflow、Proposal、Gate 多套概念竞争主视觉 |
| 状态可见性 | 7.0 | 有运行指示和执行证据，但状态词和动作尚未完全一致 |
| 错误恢复 | 6.0 | 有 checkpoint/retry；保留内容与重试影响缺少统一表达 |
| 一致性 | 5.5 | 新模块与旧页面的文案、状态投影不一致 |
| 可访问性 | 6.0 | 重绘焦点保持已改善；初始聚焦竞争和真实键盘流程待验证 |
| 视觉与密度 | 6.0 | 对话结构可保留；小字、低对比、卡片嵌套和元数据过多 |

## 五项行为问题及修复合同

本表记录缺陷发现时的行为与退出条件，不表示它们全部仍存在。当前修复状态见后文及 [连续性实现独立复核](C:/project/my-mate/docs/reviews/2026-09-15/task-continuity-implementation-review-0916.md)。

| 优先级 | 已复核的行为 | 最小修复与退出条件 |
|---|---|---|
| P1 | 切换 A→B 后仍使用 A 的共享草稿；已显示 Waiting queue 的消息被清空；New task 清空草稿 | 草稿、引用、附件和队列按任务归属，新任务按工作区保存。往返切换不丢内容、不串任务；队列恰好执行一次 |
| P1 | `/api/sessions` 创建失败前已清空输入；失败后 busy/accepted 未清理；初始 session 为 null 时错误未写入 | 请求有独立身份，失败保留输入并结束忙状态；若用户已切 B，不覆盖 B；重试只创建一个任务 |
| P1 | A 的执行方式保存请求在切 B 后返回，会调用无归属保护的 loader；有缓存时真实 loader 将当前任务改回 A | 复用选择代次和任务身份保护，后台结果更新 A 的记录，不改变 B 的标题、URL、草稿、模型或菜单 |
| P1 | 纯对话 failed checkpoint 虽生成恢复指导，但 decision 为空且无执行活动时 rail 隐藏，主路径可能没有恢复入口 | 中心直接显示失败原因、已保存内容和后端支持的下一步，不依赖存在 DAG；对应后端状态组合仍需应用验收 |
| P2 | 无本地 stream 时 Conversation usage 将持久 running 投影为 completed | 缺流显示同步/连接状态，完成只根据真实终态；切换与重连过渡不误报完成 |

具体调用链、代码行、8 个场景及源码指纹见 [使用路径复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-uiux-flow-recheck-20260916.md) 和 [原始结果](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/flow-probe-results.json)。它们执行的是修复前快照的源码函数，并对网络与外围 DOM 做隔离；旧复现脚本不应作为当前修复通过条件。草稿/队列、创建失败、旧请求归属和 usage 错误完成投影已有后续修复与定向复验；纯对话恢复入口和最终窗口竞态仍需验收。创建失败的 busy 未清理不等于新任务发送按钮必定永久禁用，因为按钮逻辑还判断是否已有 session。

## 主路径表达与视觉改进

### 1. P1：进度组件没有接入用户主路径，且阶段映射错误

[主 Tasks 页面](C:/project/my-mate/apps/studio/src/app.js) 只渲染 decision queue 和 conversation；`renderTaskGuidance` 仅被当前无入口调用的 `renderGeneratedMissionWorkspace` 引用。之前“固定四阶段已落地”的结论已纠正。

[映射代码](C:/project/my-mate/apps/studio/src/app.js) 还把所有 `decision` 放到 Review plan，而 [模型](C:/project/my-mate/apps/studio/src/task-guidance-model.js:240) 的 decision 包含计划批准、运行审批和文件审阅。直接接入旧组件会让产物审阅看起来倒退到计划阶段。

**方案：** 在现有 guidance 模型中区分决策类型，再接入实际主路径。普通问答只显示当前状态；真实多步骤任务才显示阶段。真实 Proposal 才有“审阅计划”；运行审批仍属于执行，文件审阅属于交付。需操作状态只有一个主动作，正常运行明确“无需操作”，不增加无意义按钮。

### 2. P1：新任务归属摘要与执行方式可能互相矛盾

[新任务摘要](C:/project/my-mate/apps/studio/src/app.js) 固定写 `Automatic routing`，不会随 Main Agent only 或选定 Workflow 改变。这条新增信息尚未成为可信的任务上下文。

**方案：** 摘要从同一路由模型生成；创建前明确工作区、主模型、执行方式，创建后从持久任务绑定显示归属。若子 Agent 使用不同模型，标签必须说明这里只是主模型。独立草稿和侧栏运行状态要一起验收。Tasks counter 当前基于已加载的 inventory，未经分页验证不能说是完整全局计数。

### 3. P1：失败、等待与交付缺少一致的用户解释

[Workflow 抽屉](C:/project/my-mate/apps/studio/src/task-activity-view.js:189) 在没有结果时可能只描述已结束，运行时则要求“重新打开以刷新”。[控制器](C:/project/my-mate/apps/studio/src/task-activity-controller.js:90) 按需加载，已打开时会复用当前缓存；关闭后重开会重新请求，但不等于持续订阅最新结果。静止的面板容易让用户误判任务卡住。

**方案：** 统一“发生了什么 / 已保留什么 / 下一步”的恢复卡片；按钮必须来自后端真实恢复能力，支持局部恢复时才能说“仅重试汇总”。显示更新时间、刷新入口并订阅当前运行。最终答案、文件与验证结论优先；区分“已生成、已验证、可下载、已应用到工作区”，不能把隔离区内容说成已落盘真实目录。

### 4. P1：初始异步聚焦仍可能抢占上层面板焦点

重绘恢复已检查顶层面板，但 [首次 focus timer](C:/project/my-mate/apps/studio/src/app.js) 仍直接聚焦 Workflow 关闭按钮；若 Agent 面板先打开，焦点可能回到被遮挡内容。此为源码竞争条件，尚未在本轮实际 Electron 复现。

**方案：** 初始聚焦也核对顶层面板和任务身份，关闭时恢复到重绘后的逻辑触发按钮。宽屏使用一个可收起检查区，减少多层遮罩；窄屏使用模态时完整支持 Tab、Shift-Tab、Escape 和返回焦点。DOM 顺序与实际 z-index 是否一致必须真实验证。

### 5. P2：字号与对比度不足，视觉空间分配不合理

实际新任务窗口里，主标题周围留白很大，工作区路径、归属及辅助提示却很小。[归属摘要](C:/project/my-mate/apps/studio/src/styles.css:2556) 父级字号为 11px，[工作区路径](C:/project/my-mate/apps/studio/src/styles.css:11373) 为 10px。归属标签 `#98a2b3` 在白底上的对比度约 **2.58:1**，低于普通小字常用的 4.5:1 标准；该计算不代表整站可访问性审计，也不将其套用于颜色不同的目录路径。

**方案：** 正文 14–16px，辅助文字原则上 12–13px；复用 semantic tokens，提高主要页面的对比度。固定可见输入区，正文独立滚动；统一 8/12/16/24px 间距和图标。减少卡片嵌套、badge 与重复元数据；预算、版本、condition 放技术详情。已有 reduced-motion 规则应保留并实测，不能再列为“完全缺失”。

### 6. P2：设置层级过深，模型连接引导重复

[导航](C:/project/my-mate/apps/studio/src/app.js) 将 Settings、Provider & Skills、System details 放在 Advanced 中。实际无模型的新任务页同时给 Set up model 和 Open Settings，且两个按钮分别前往 Settings 与 model setup，并非同一行为；用户难以理解哪个能解除当前阻塞。

**方案：** 固定设置入口，分为“模型与连接 / Agent 与能力 / 工作区与运行 / 记录与诊断”；初次连接给一个明确动作，并保留未发送输入。高级工作流编辑和审计留在次级入口，Legacy records 默认折叠；保持现有 deep link 可用。

### 7. P2：状态词与语言不统一

Activity view 的 fallback 字典与 App 注入的 [taskStatusLabel](C:/project/my-mate/apps/studio/src/app.js) 不同；后者将 `pending` 一律解释为等待用户，未识别状态直接替换下划线。节点排队是否需要用户必须结合实体语境判断。[高级 DAG 卡片](C:/project/my-mate/apps/studio/src/app.js) 仍默认暴露很多技术字段。中文任务配英文系统文案也增加理解成本。

**方案：** 复用生命周期模型，按实体明确排队、运行、等输入、等审批、完成、失败、取消。先统一核心中文主路径，保留模型和 Agent 专名；不把整站 i18n 重写设为前置任务。原始状态码留在高级审计。

### 8. P1（验收）：源码测试可由注释满足，无法证明实际体验

[App 适配函数](C:/project/my-mate/apps/studio/src/app.js) 的注释保留旧 DAG markup，regex 测试仍会命中，而实际渲染已委托 `task-composer-view.js`。这解释了旧断言与新文案为何可同时“通过”。

**方案：** 从当前根渲染器构造真实状态，断言输出 DOM；移除专为匹配旧测试保留的 markup 注释。以少量真实应用交互覆盖任务创建、审批、恢复、交付和焦点。协议单测继续保留，不能以字符串命中代替主路径证据。

## Settings、Inbox、Memory、Skills 的新增发现

[全局补审](C:/project/my-mate/docs/reviews/2026-09-15/astra-uiux-global-surfaces-20260916.md) 又核对了四个实际源码函数场景及完整 Setup 焦点链。以下为**尚未完整闭合**的问题，不能与前述 Tasks 连续性修复混淆。Skills 的前端防护已补充并通过 4/4 定向检查；服务端绑定及真实安装仍未闭合，其余项仍是待实施方案。

| 优先级 | 当前问题 | 用户影响与落地要求 |
|---|---|---|
| P1 | Skills 旧 scan 的批准可与新路径混用 | Terra 已在 v8 之后的源码补充路径失效、安装前重扫和摘要比对；后端仍接受 boolean 批准，必须把安装绑定已审阅的包摘要，防止两次请求间包变化；真实安装验收未完成 |
| P2 | 新 Provider 草稿回退到旧连接的 Verified，Finish setup 可点 | 未保存验证的新配置看似可用；验证绑定具体连接及保存版本，new/dirty 不能沿用旧状态 |
| P2 | Inbox 有 session_id 的审批仍依赖当前 mission/run 映射 | 能批准却不能打开所属任务；优先直接 session 深链，缺标题可回退，保留上下文审阅入口 |
| P2 | Memory 19 个请求共用 Promise.all，非核心诊断失败也丢弃新 records | 用户看到旧列表或空页面；核心列表独立更新，诊断局部降级，旧结果明确标记 |
| P2 | Setup 弹窗开/关没有初始和返回焦点契约 | 键盘操作丢位置；所有打开/关闭和异步重绘路径统一恢复逻辑触发器 |

上述前四项为函数复现，焦点缺口由源码证实；实际 Windows 操作观察到 Setup 可 Escape 关闭，但尚未完成键盘与读屏整链验收。Provider/Skill 权限问题应与产品导航调整一起修复，不能只换标签与按钮颜色。

Skills 前端补修后的 app.js 指纹为 `F2BCFD4840ABF42E620631841CDFC673246BCF90F66867C9AD6683D5AEF758DE`；4/4 定向测试、语法检查通过。旧 composer 提取测试漏装真实 helper，隔离 v8 快照同样失败；仅修复测试依赖后该单文件 7/7，原始绑定先行、发送归属和不抢回选择的断言均保留。最近 Studio 总检查为 431/432；剩余失败为 `optimization-integration-ui.test.mjs:83`，其静态断言未匹配 `selectionCapabilityId !== workspace.capabilityId`。需进一步验证它是陈旧断言还是实际归属保护缺口，不能称全绿。此源码快照尚未重新打包，不能套用 v8 的窗口证据。

另有主审的真实启动失败补证：v7 升级被数据库兼容检查拦截时，原生窗口标题为 `My Mate could not start`，约 365px 宽的长对话框几乎全部展示 `Service exited (1)`、本地路径、JavaScript 堆栈和 `RELATIONAL_STARTUP_GATE_BLOCKED`；唯一结束提示是 `Check the local service configuration and try again.`。这不是原型或函数猜测。建议将其并入失败反馈工作包：首先说明“升级尚未完成、服务未启动”，仅在实际确认后说明数据保留情况，提供受支持的重试/查看日志入口，堆栈进入可复制详情。不能让用户自行理解内部 adapter/schema，也不能以清空数据作为默认恢复建议。

## 推荐编排与原型

已有基础应保留：Tasks rail 已有 Workflow 折叠、原地审批和 Agent 详情；不能把高级 DAG 页面技术字段很多，概括成主任务页完全没有渐进呈现。执行选择器已改为 Execution/Automatic/Main Agent only；剩余问题是高级 Workflow 列表只有分组标题，尚未折叠。首次焦点仍有竞争风险，但已有 Tab、Escape、重绘焦点保护和 reduced-motion，不应推倒重做。

```text
左侧：任务与工作区          中间：任务与对话             右侧：按需详情
固定新建任务入口            工作区 / 标题 / 主模型       执行 | 文件 | 活动
运行与待处理数量            当前状态与必要的下一步       Agent 目的与进展
任务列表 + 状态文字         需求 → 进展 → 最终结果       技术字段折叠
固定设置入口                固定输入区                   窄屏按需打开
```

建议使用多 Agent 不代表已创建运行，简单问答不强制展示 DAG。流程图解释并行、依赖和阻塞，不能替代人能读懂的状态说明。结果区明确实际交付，技术详情保持可追溯。

原型包含新建、计划、并行执行、等待确认、失败恢复和结果交付；演示独立草稿、后台任务提示、执行中审批、局部恢复文案、文件优先交付与设置分组。原型浏览器交互验证不计入产品 E2E。

本轮修正了原型在窄屏隐藏唯一设置入口的问题；在 390×844 实际打开设置分组，320×720 检查入口和排版后恢复默认视口。此项仅修改独立 HTML 原型，产品中的设置导航尚未改动。

## 已改与未闭合

| 项目 | 真实状态 |
|---|---|
| Execution mode、Automatic、Main Agent only | 源码已改，v5 窗口看到 Execution 入口。高级 Workflow 目前是分组标题，尚非折叠 |
| Workspace / Agent / Model 摘要 | 源码与可访问性树可见；Agent 固定文案待修 |
| Tasks 运行数量 | 源码已改；跨任务和分页范围待验收 |
| 按任务保存草稿和等待队列 | 源码修复与独立复验已完成 13 场景；包含当前工作区已知 session 的刷新后后台发现和恢复提示，最终包待验。草稿/File 仅内存，队列持久于 sessionStorage |
| 创建失败及执行方式保存的选择归属 | 已实现请求/选择代次保护，定向测试通过；最终 Electron 竞态待验 |
| 断线队列重试与幂等回执 | 已有重试入口、有限退避和 receipt-first；后端双进程真实 WS/Provider 计数与保留期测试已过。v8 在原 v6 primary profile 升级启动已通过，完整应用恰好一次未验收 |
| Windows 原生工作区选择与单次创建 | v6 中实际导入 project-a；v8 原生输入发送创建一个 Task，侧栏及后端 task_workspace.project 均归 project-a。A/B 切换、重载及并行归属尚未完整验收 |
| 同一任务的状态与回复来源 | v8 实际出现顶部 Completed、侧栏 Clarifying；持久 provider 回复显示 Local response。已记录缺陷，未修复 |
| Workflow 标题标注、重绘焦点保持 | 有定向测试；初始 timer 与嵌套操作仍待验收 |
| 四阶段进度 | 主路径未调用且映射不正确，未完成 |
| 状态文案与技术错误折叠 | drawer 局部已改，全局未统一 |
| 完整视觉和信息架构改版 | 交互方向原型已交付，尚未集成 |
| Electron 完整 E2E | 未完成，不能宣称已覆盖所有改动 |

此前 UI 23/23、后续 focus/primary-path/controller 19/19 是对应源码时点的结构与行为证据。此次原型脚本语法检查通过，浏览器实际操作核对六种状态、计划启动与独立草稿保留，并观察 1280×720、390×844 布局；[原型验证记录](C:/project/my-mate/docs/reviews/2026-09-15/uiux-prototype-validation-20260916.json) 包含文件指纹及未验收范围。最终产品必须重新构建并独立验收。

早期 v5 隔离启动出现过 `mojo platform_channel` 权限拒绝，详见 [E2E 状态复核](C:/project/my-mate/docs/reviews/2026-09-15/production-e2e-status-0916.md)。后续 v6 使用独立 profile、26472–26476 端口及 runtime 数据完成原生文件夹选择，v8 在同一数据上升级并完成一次任务创建发送。完整业务 E2E 仍未通过，Docker daemon 不可用的 Skill/Worker 容器路径也未验收。用户正在使用的 v5 实例与 Provider 未改动。

## 落地顺序和职责

GPT-5.6 Terra 负责实现，Astra 独立复核，主审把控状态合同、跨包 review 和最终窗口验收。第 1 包及其回执可靠性依赖已在执行；第 2–3 包的完整界面调整仍是后续方案，尚未整体集成。

| 顺序 | 工作包 | 接口边界与退出条件 |
|---|---|---|
| 1 | 连续性、输入与请求归属 | Terra A 负责按任务保存草稿/队列、创建失败恢复和旧请求保护；A/B 往返不丢输入、不误发、不抢回旧任务，队列恰好执行一次 |
| 2 | 可信状态、审批和失败恢复 | Terra B 先完善 guidance/projection，再串行接根渲染；普通问答无假 Workflow，计划/执行审批/文件审阅不混用，failed 有真实可用动作，缺流不冒充完成；优先关闭 Skill 审批跨包及 Provider 伪验证问题 |
| 3 | 视觉规范、导航与检查器 | Terra C 可先并行做样式和独立 view，App 接线在前两包交接后集成；主模型/执行方式摘要一致、设置可发现、小字/对比度和焦点解决；Inbox 有任务上下文，Memory 局部失败可用 |
| 4 | 交付与应用 E2E | 验收角色用最终构建和隔离 profile；主审实际操作任务切换、排队、创建失败、审批、恢复、文件交付、键盘和缩放；每项保留状态及窗口证据 |

不能让多个 Agent 同时无约束修改 `app.js`。各包先约定 projection 输入与组件出口，再串行集成；不引入新框架或整库重写。

必须验收：模型引导与草稿保留；同 workspace A/B 并行与归属；自然语言多 Agent → Proposal → 确认 → 并行 → 汇总 → 审核拒绝/返工 → 完成；审批、文件审阅、取消、Provider 失败和恢复；窗口重载；返回已有任务的滚动和草稿；Tab/Shift-Tab/Escape；100%/125%/150% 缩放与窄窗口；文件打开、保存、应用文案与实际副作用一致。

退出条件是用户入口的实际操作与真实状态一致、无阻断缺陷，并保留最终源码/构建指纹、数据根和操作过程证据。API 预置 DAG、独立 HTML 原型和源码 regex 均不能替代这一验收。
