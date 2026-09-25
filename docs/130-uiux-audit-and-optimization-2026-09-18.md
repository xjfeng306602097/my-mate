# Studio / Desktop UI·UX 审计与优化方案

日期：2026-09-18
证据：`output/desktop-ui-design-acceptance-20260917-final/`（2026-09-18 生成的真实界面截图，非设计稿）
审计屏幕：`default-tasks` · `default-new-task` · `existing-task-rail-open` · `narrow-task`

---

## 0. 先说做对了什么

这轮 UI 重做有几个明确正确的决策，不要在后续优化里丢掉：

1. **导航从 13 个目的地折成 4 个**（Tasks / Scheduled / Inbox / Advanced）。这是整轮最大的产品进步——之前 Studio 同时是 7 个产品。
2. **新任务页收敛成单一输入框**："What should My Mate work on?" + 一个 composer + workspace/model/execution 三个 chip。这个心智是对的，和 Claude/ChatGPT 的入口一致。
3. **"NEXT STEP" 卡片 + 四步进度条**（Understand request → Review plan → Run task → Deliver result）。把内部 DAG 状态翻译成用户能读懂的四步，方向完全正确。
4. **视觉基调干净**：浅色、克制的圆角、蓝色单一强调色、留白充足。不花哨，适合长时间工作。
5. **窄屏下侧栏会折成横向 tab bar**，说明响应式是被考虑过的。

以下问题都建立在"底子是好的"这个前提上。

---

## 1. P0 — 必须先修（这几条直接损害可信度）

### 1.1 同一屏出现四个互相矛盾的状态 🔴

`existing-task-rail-open.png` 一屏之内：

| 位置 | 显示 |
|---|---|
| 标题右侧徽章 | `Failed` |
| 标题最右 | `Blocked` `5/5`（橙色） |
| NEXT STEP 卡片 | `Failed` + "The task stopped before completion" |
| 右侧 rail | `Failed` + **"5 of 5 succeeded"** |
| 会话区 Workflow progress | 四个节点全部 `Completed`（绿色） |

**用户看到的是：5 个节点全成功、4 个 chip 全绿，但任务失败并且被阻塞。** 这不是视觉问题，是这套系统在前几轮评审里反复出现的"终态词表不统一"直接渗透到了界面。

**修复方向**：
- 全屏只允许**一个权威状态源**。由后端下发一个 `task_status` + 一句 `status_reason`，前端任何地方不得自行推导。
- `Blocked 5/5` 与 `Failed` 二选一。若语义是"5 个节点成功但整体失败"，必须显式说出来：`Failed — 5 nodes succeeded, blocked at delivery`。
- Workflow progress 的 chip 不能在任务 Failed 时全绿。失败节点要染色并定位。

### 1.2 原始 JSON 直接渲染进会话 🔴

`existing-task-rail-open.png` 会话区顶部逐字出现：

```
{"status":"completed","summary":"Deterministic DAG worker result.","evidence":{"fixture":"desktop-acceptance","deterministic":true}}
```

**修复方向**：会话渲染器加一道"结构化 payload 不直出"的守卫——能解析成已知 schema 的渲染成卡片（summary 作正文、evidence 折叠）；解析不了的收进 `<details>` 或"查看原始数据"，绝不裸奔在主surface。

### 1.3 会话区没有传达任何信息 🔴

31 条消息，可见的每一条都是：

```
My Mate › Completed
Workflow update / Desktop Acceptance reviewer / desktop-acceptance-deterministic
```

标题、角色、模型三段全是机器串，**用户读完 31 条也不知道发生了什么**。这个页面叫 "CONVERSATION / Task conversation"，但它实际是一条系统状态流。

**修复方向**：
- 区分两种内容：**对话**（用户与 Main Agent 的往返）和**执行事件**（节点状态变更）。执行事件默认折叠成一行时间线，不占会话流。
- 每条执行事件必须有一句人话摘要（后端 `step_summary` 字段），而不是 `角色 / 模型` 的拼接。
- `Workflow update` 这种词对用户零信息量，删掉或替换成实际做了什么。

### 1.4 标题被内部 ID 吃掉 🔴

`ACCEPTANCE_PLAN_MU4G7FKT Research this task with two independent branche…`

机器 token 占了标题前 40% 的宽度，真正可读的标题被截断。

**修复方向**：ID 降级为标题下方的小号次要信息或 hover 显示；标题只放人类可读部分。

---

## 2. P1 — 信息架构与密度

### 2.1 右侧 rail 打开后几乎不增加信息

对比 `default-tasks.png`（rail 开）与 `existing-task-rail-open.png`：rail 里的 "Task activity / Failed / 5 of 5 succeeded / Review failure 按钮" 与左侧 NEXT STEP 卡片**内容几乎完全重复**，包括同一个 `Review failure` 主按钮出现两次。rail 占了约 25% 宽度，下半部分大面积空白，只有一段 "Agent work, decisions, and outputs. Open for the full timeline." 的说明文字和一个 `ACTIVITY 2` 计数。

**修复方向**：
- rail 的职责应该是 NEXT STEP **不该承载的深度内容**：完整节点时间线、每个节点的输入输出、证据。
- 同一个主操作（`Review failure`）全屏只出现一次。
- 若 rail 无内容可展示就不要默认打开。

### 2.2 新任务页 60% 是空白，而解决冷启动的入口被折叠了

`default-new-task.png`：composer 居中，上方约 35%、下方约 30% 完全空白。而唯一能解决"新用户不知道能做什么"的入口 —— `▶ Need a starting point?` —— 是**默认折叠的小号文本链接**。

这与前几轮评审反复指出的"零内置模板、空态需手搓一张图"是同一个问题的 UI 表现。

**修复方向**（低成本高回报）：
- `Need a starting point?` **默认展开**，直接铺 4–6 张示例任务卡（点一下就填进输入框）。
- 示例要覆盖真实场景，且用人话，不要出现 MissionSpec / DAG / proposal 这类内部词。
- 空白区域正好容纳这些卡片，不需要重新布局。

### 2.3 同样三个事实连写两遍

composer 底部 chip 行已有 `project-a` / `desktop-acceptance-...` / `Auto`，紧接着下面一行又写 `Workspace project-a  Execution Auto  Main model desktop-acceptance-deterministic`。

**修复方向**：删掉摘要行；chip 的截断问题用 `title` 属性或加宽解决，而不是靠下面再抄一遍。

### 2.4 节点 chip 截断到无法区分

`Acceptance w…` / `Acceptance w…` / `Acceptance sy…` / `Acceptance R…` —— 前两个完全一样。

**修复方向**：截断时保留**区分度最高的部分**（尾部），或改为两行显示（角色 + 名称）。

### 2.5 "Conversation usage 22 tokens" 放在主导航底部

22 tokens 对用户没有任何决策价值，却占据了和 Settings 同级的位置。

**修复方向**：用量信息移到任务详情或 Settings；主导航只放导航。

---

## 3. P2 — 细节与响应式

### 3.1 字符串拼接缺口

`Workflow details5/5` —— 缺空格。这类是 UI 可信度的慢性杀手，建议在 `desktop-ui-design-acceptance-e2e.mjs` 里加一条文本规范断言（数字与字母间必须有分隔）。

### 3.2 文件系统路径泄漏进主导航

侧栏每个 workspace 下方显示 `C:\project\m...`，窄屏下变成完整的 `C:\project\my-mate\tmp\desktop-resilience-...`。

**修复方向**：默认只显示 workspace 名；路径放 hover 或详情。窄屏尤其不该显示。

### 3.3 窄屏是"线性化的桌面布局"，不是响应式设计

`narrow-task.png`：导航 + workspace 树 + 搜索框 + Settings 占据了**从顶部到约 55% 高度**的全部空间，"NEW TASK" 标题才出现。用户要滚过整个导航才能到达主操作。

**修复方向**：窄屏下 workspace 树应折叠进抽屉或 Tasks tab 内部，首屏直接给内容。Settings 不应该夹在导航和内容之间。

### 3.4 两个 "New task" 入口

侧栏顶部一个全局 `+ New task`，project-a 下面又有一个 `+ New task`。两者语义不同（全局 vs 指定 workspace）但视觉权重接近，容易误点。

**修复方向**：保留全局主按钮；workspace 内的改成 hover 才出现的轻量图标，或直接去掉（全局按钮里选 workspace 即可）。

### 3.5 "Unassigned tasks / Created before Workspace"

这是内部数据迁移概念，不该出现在用户导航里。

**修复方向**：改成用户能理解的措辞（如"未归类"），或在迁移完成后移除。

---

## 4. 建议的优先级与工作量

| # | 修复 | 优先级 | 工作量 | 为什么 |
|---|---|:--:|:--:|---|
| 1 | 单一权威状态源，消除四处矛盾 | **P0** | M | 这是可信度问题，也是后端契约问题，必须一起改 |
| 2 | 结构化 payload 不直出会话 | **P0** | S | 一道渲染守卫 |
| 3 | 会话区拆分"对话"与"执行事件" | **P0** | M | 会话现在零信息量 |
| 4 | 标题去 ID 化 | **P0** | XS | 一行改动 |
| 5 | `Need a starting point?` 默认展开 + 4–6 张示例卡 | **P1** | S | 冷启动问题最低成本的解，且不需要后端 |
| 6 | rail 改为承载深度内容，去重主操作 | **P1** | M | 当前 rail 是纯浪费 |
| 7 | 删 composer 摘要行、修 chip 截断 | **P1** | XS | |
| 8 | 路径不进主导航 | **P2** | XS | |
| 9 | 窄屏导航折进抽屉 | **P2** | M | |
| 10 | 文本规范断言进 e2e | **P2** | S | 防回归 |

**建议顺序**：4 → 2 → 7 → 5（都是 XS/S，一天内能全做完且立刻可见）→ 1 → 3 → 6（需要后端配合的三条）→ 8/9/10。

---

## 5. 一条结构性建议

当前 UI 的根本张力是：**它同时想当"对话产品"和"工作流控制台"**。

- 会话区想当对话，但内容全是执行事件 → 两边都不成立
- NEXT STEP 卡片想当引导，但和 rail 重复 → 引导被稀释
- 四步进度条是对的抽象，但没有和下面的节点 chip 建立视觉关系

建议明确分层：

```
第一层（永远可见）：NEXT STEP — 现在该做什么，一个主操作
第二层（默认展开）：对话 — 只有人与 Main Agent 的往返
第三层（默认折叠）：执行时间线 — 节点、证据、原始数据
```

`Task activity` rail 就是第三层，不该重复第一层。四步进度条点击某一步应该直接跳到第三层对应位置——现在它是静态装饰。

---

## 6. 审计边界

- 基于 2026-09-18 的 8 张验收截图，**未运行实际应用**，因此交互反馈、动效、加载态、错误态、键盘可达性、深色模式均未评估。
- 截图来自 deterministic 验收场景（模型名 `desktop-acceptance-deterministic`），真实使用中的文案密度和数据量可能不同。
- 未评估 `default-memory` / `default-library` / `default-scheduled` / `default-agents` / `default-settings` 五屏的细节。
- 无障碍（对比度、焦点顺序、ARIA）未做系统检查，建议单独跑一轮。
