# Studio 当前功能梳理

日期：2026-08-05  
范围：基于当前工作区源码和既有交付文档梳理，尤其是 `apps/studio/src/app.js`、`apps/studio/README.md`、`docs/87-conversation-first-task-workspace-delivery-handoff.md`。当前仓库存在大量未提交改动，因此本文描述的是“当前工作树已经呈现/接入的 Studio 能力”，不等同于 clean release 承诺。

## 1. 产品定位

My Mate Studio 现在的核心定位是一个对话优先的任务工作台，而不是单纯的 Workflow 模板编辑器。

它把用户入口组织成三层：

1. 任务层：从自然语言创建 Task，在对话中澄清目标、确认计划、执行、查看结果。
2. 监督层：查看 Agent/DAG 运行、审批、人类输入、Workspace Change Set、Preview、运行图和恢复入口。
3. 系统层：管理模型连接、MCP、Skills、Agent、Memory、治理、身份、运行时和桌面服务。

## 2. 当前导航结构

Studio 主导航分成四个标签页：

| 标签 | 当前入口 | 说明 |
| --- | --- | --- |
| Tasks | 当前 Task 列表和任务工作台 | 默认任务入口，创建、打开、归档、恢复、切换 Task。 |
| Scheduled | Scheduled Tasks | 创建和管理定时任务。 |
| Inbox | Inbox | 只展示需要用户处理的审批、输入、通知、Memory 候选和文件变更。 |
| Advanced | Agents、Workflow library、Workflow editor、Runtime dashboard、Memory、Settings、Provider & Skills、System details、Mission records、Session records | 面向构建、运行和系统治理的高级入口。 |

## 3. 任务与对话工作台

### 3.1 新建 Task

当前 Studio 支持从首页自然语言创建任务：

- 输入任务说明、约束、文件和验收标准。
- 选择或继承执行路线，包括自动路由、模板路线等。
- 检查当前模型连接是否已验证；未配置时引导到 Setup。
- 在 Desktop 环境中要求先绑定 Workspace，避免新任务没有可操作项目目录。

### 3.2 对话优先的活跃 Task

打开 Task 后，中心区域以 Conversation 为主，而不是把进度、Agent 活动和结果平铺成多个同级面板。

已具备能力：

- 用户和主 Agent 对话作为主要上下文。
- Decision/确认事项可临时成为中心内容。
- 展开的 Preview 可临时占据中心区域。
- 对话消息支持 Markdown、代码高亮、Mermaid 图、Artifact 预览入口。
- 对话轮次可以展示工具步骤、状态、时长、Provider/model/usage 等执行线索。
- 对长任务显示 Conversation usage、耗时和继续执行状态。

### 3.3 Task 右侧活动栏

Task 右侧活动栏是稳定的三标签结构：

| 标签 | 当前能力 |
| --- | --- |
| Guide | 展示真实 DAG/Agent delegation 步骤，按 Needs attention、In progress、Queued、Completed 分组；等待用户、失败、运行中状态会更突出；可从步骤进入 Agent 详情。 |
| Outputs | 展示最终交付物、支持性 Agent 输出、待审文件变更；区分 final result 和 supporting output，减少重复展示。 |
| Preview | 展示任务拥有的浏览器 Preview；支持 reload、desktop/mobile viewport、Console、expand、close 等控制。 |

### 3.4 Agent 委派与详情

当前 Task 工作台已经把 delegated Agent 工作内嵌到父任务对话中：

- Agent 组跟随触发它的主 Agent 消息出现。
- Agent 行展示角色、状态、最新摘要和输出数量。
- 点击可打开 Agent drawer。
- Agent drawer 包含 Summary、Conversation、Activity、Outputs。
- Agent 输出会和最终结果去重，避免同一交付物重复出现在父任务多个位置。
- Agent gate 等待用户时可以在工作台中处理。

### 3.5 DAG Proposal 与执行确认

任务对话中已经接入 DAG Proposal 相关功能：

- 从 intent 生成 DAG draft 或 proposal。
- 展示 MissionSpec 摘要、步骤目标、节点类型、输入/输出约束。
- 展示 Agent 推荐、Skill 推荐、模型/运行时绑定和推荐原因。
- 支持在确认前编辑 assignment、skills、工具意图等。
- Workspace 授权检查通过后才能确认 proposal。
- Confirm 后可以启动 workflow/DAG run。
- 失败、Human Gate、恢复和重试入口从 canonical 状态投影出来。

## 4. Preview 与 Workspace 文件

### 4.1 Task-owned Preview

当前 Studio 已接入 Desktop Preview surface：

- Preview 属于 Task，不是通用浏览器标签。
- Preview 可以在右栏和中心展开模式之间移动，同一时间只挂载一个原生 surface。
- 支持 reload、back、forward、desktop/mobile viewport、Console、DevTools、external open、close。
- Console 和 network failure 信息以有界列表展示。
- Preview stale/crashed 后要求显式 reopen。
- Modal、Agent drawer、Task switch 等阻塞 UI 出现时会卸载原生 surface，避免覆盖 Renderer UI。

当前边界：

- 目前已交付的是静态/已注册 Preview 能力。
- `TW-05` 监督式开发服务器 Preview 仍是下一阶段能力，不属于当前已完成功能。

### 4.2 Workspace 绑定与文件上下文

当前 Studio 支持：

- Desktop Workspace 列表和当前 Workspace 绑定。
- 新 Task 继承当前 Workspace。
- Task 级文件/Artifact/输出清单。
- 本地上下文引用可通过拖放或文件选择器进入 Task。
- 浏览器安全限制下，拖放本地文件目前保存 metadata/reference，不等于直接读取任意本地路径或上传完整字节。
- Workspace 文件和生成输出可作为任务上下文展示。

### 4.3 Workspace Change Set 审核

Inbox 和 Task 内均已有 Workspace Change Set 审核界面：

- 三栏式 review：待审 Change Set、文件列表、diff 内容。
- 支持 added/modified/deleted 计数。
- 支持 bounded text diff。
- binary、too_large、旧格式 diff 会显示大小和 SHA-256 等元数据。
- 用户显式 Apply/Reject。
- Artifact 生成文件可以选择保存到 Workspace 或仅保留在 Task。
- 应用后的文件可通过 Desktop 打开文件或文件夹。

## 5. Inbox

Inbox 当前定位是“只放需要用户处理的事项”。

已支持类别：

- Approvals：审批通过或拒绝。
- Human Inputs：任务需要补充信息时跳转到对应 Task。
- Notifications：打开 Task、标记已读、dismiss。
- Supervision alerts：查看并处理监督告警。
- Memory candidates：Approve/Reject 推断出的 Memory。
- Workspace Change Sets：Apply/Reject 文件变更。

Inbox open count 会汇总审批、输入、告警、Memory 候选、未读通知和打开的 Change Set。

## 6. Scheduled Tasks

当前 Studio 支持定时任务管理：

- 创建新 Schedule。
- 选择创建新 Task 或恢复已有 Task。
- 配置名称、时区、模型连接、Task 标题/目标、提示词。
- 支持 once、interval、cron 三种 recurrence。
- 配置 autonomy mode。
- 显示 pre-authorization 文案，解释不同 autonomy 下允许自动执行的边界。
- Run now、History、Edit、Pause/Enable、Delete。
- 历史记录可以打开对应 Task。

## 7. Workflow Library 与 Workflow Editor

### 7.1 Workflow Library

Library 展示当前 published workflows：

- 显示可复用 workflow 数量。
- 展示名称、描述、步骤数和发布状态。
- 可以选择某个 Workflow 作为 Task 起点。
- 没有可用 workflow 时引导到 Workflow builder。

### 7.2 Workflow Generator

Workflow Generator 支持从 intent 生成可编辑 workflow：

- 输入业务目标和 Inputs JSON。
- 配置最大 Agent 节点数。
- 生成步骤或推荐已有 workflow。
- 展示 template candidates、分数、匹配证据、domain/coverage/readiness 等信息。
- 展示 candidate plan、frontier、compiled nodes、registry provenance。
- 展示 DAG draft、registry recommendations、validation warnings。
- 用户确认后可以打开编辑器或保存为 draft workflow。
- 生成内容不会自动 publish。

### 7.3 Workflow Editor

Workflow Editor 已具备四个主要视图：

| 视图 | 当前能力 |
| --- | --- |
| Template basics | 编辑名称、描述、workspace scope、metadata 等模板基础信息。 |
| Flow canvas | 图形化编辑节点和边；支持 add/remove/edit node、add/remove/edit edge、选择节点/边打开 inspector、zoom、fit、pan、full screen、undo/redo、拓扑校验和 unsaved changes 预览。 |
| Controls | 编辑输入 schema、runtime policy、审批策略、Agent bindings、metadata JSON 等高级控制。 |
| Review | 本地校验 warning、预览 payload、保存 draft、publish。 |

支持的节点类型包括：

- agent_task
- approval
- human_input
- notify
- condition
- fanout
- reducer
- tool_task
- planner
- end

已支持 Workflow 版本能力：

- 查看 version history。
- published workflow 只读。
- 创建 draft/new version。
- derive variant。
- archive。
- lineage/history 用于审计和恢复。

## 8. Agents 工作区

Agents 工作区分为 Catalog、Activity、Compare。

### 8.1 Agent Catalog

支持创建和编辑 reusable Agent 定义：

- Agent 名称、角色、描述、责任边界。
- 系统指令。
- Capability 授权/限制。
- Skills 选择和锁定。
- Dynamic Skills、Sub Agent delegation 开关。
- 输入/输出 contract。
- acceptance criteria 和 verification steps。
- 模型路由：inherit task model、prefer model、pin model。
- 高级 routing：质量/成本/延迟偏好、fallback models、model escalation。
- 高级策略：memory、automatic recall、context compression、sandbox、timeout、tool rounds、Workspace read/write/deny globs。
- Save draft、Publish Agent、Disable。

### 8.2 Agent Activity

支持查看 Agent DAG 运行：

- DAG 列表和运行状态。
- 运行详情、checkpoint、gates、nodes、evidence、state view、messages。
- Run、Retry、Cancel。
- 处理 human gate。
- 查看节点 evidence。
- 添加/查看 state edits，审批或拒绝 state edit。
- Fork DAG。

### 8.3 Run Compare

支持按 workflow stable steps 对比多次运行：

- 最近 run 横向对比。
- 每个步骤 cell 展示状态、Agent、模型、attempt、result preview、artifacts。
- 可打开具体 run。
- N/A 表示该步骤在某个 workflow revision 中不存在。

## 9. Provider、MCP、Skills 与 Governance

`Provider & Skills` 工作区包含 Connections、MCP、Skills、Governance 四个页签。

### 9.1 Provider Connections

当前支持：

- 新增/编辑 provider connection。
- 支持 OpenAI/Codex、Claude、GLM、Kimi、自定义 endpoint 等运行时/预设。
- 支持 managed API key 或 environment credential。
- 配置 models、default model、endpoint。
- 测试/验证 connection。
- disable connection。
- 检查 connection references。
- 将可迁移引用迁移到 replacement connection/model。
- 无未来依赖后永久删除 connection。

### 9.2 MCP Servers

当前支持：

- 新增/编辑 MCP server。
- 支持 stdio/Desktop 和 Streamable HTTP。
- 支持官方 preset 和 custom server。
- 配置 command/args/environment 或 URL/headers/secrets。
- 配置 include/exclude tools、risk overrides、connect/tool timeout。
- Test、Enable/Disable。
- 展示 discovered tools 和 risk level。

### 9.3 Skills

当前支持：

- 查看 registry skills。
- 创建/编辑 skill registry record。
- disable skill。
- 从 Skill lockfile 合并可选 skill 列表，用于 Agent 能力配置。

### 9.4 Governance

当前支持：

- 查看和保存 governance policy。
- advisory/enforced 模式。
- staged governance changes。
- 对 proposal 独立 approve、reject、apply。
- 在 enforced 模式下，Agent Profile、Skill、Template 等受保护生命周期操作会先进入治理 proposal。

## 10. Runtime Dashboard

Unified Dashboard 汇总运行状态、成本、性能和待处理热点。

当前支持：

- 时间窗口过滤：24 hours、7 days、30 days。
- Run status 过滤：all、active、terminal、completed、failed、cancelled。
- previous period 对比。
- 展示 Sessions、Runs、Pending Approvals、Human Inputs、Patch Confirms、Recent Failures。
- Runtime Health：storage backend、execution runtime、workers、queue、cleanup、reconciliation、container 状态、planner、template 数。
- Observability：run/job success rate、P95 latency、retry rate、token usage、effective cost。
- Cost attribution：按 Agent/model/work package 等归因，展示 coverage、tokens、cost source。
- Correlations：Run/Trace、Runtime、Events、Evaluation、Usage。
- Hotspots：Waiting Runs、Recent Failures、Approval Backlog、Human Input Backlog。
- 从 hotspot 直接跳转到对应 Task 的 graph 或 execution queue。

## 11. Memory Center

Memory Center 已经是一个完整的 Memory 管理面板。

当前支持：

- Canonical memory 搜索与筛选：status、scope、kind。
- Guided Memory setup：响应偏好、验证/交付约定、项目约定、private storage。
- Canonical records：查看、编辑、删除、恢复、purge。
- Pending review：approve/reject memory candidates。
- 当前 Task recommendations、feedback、overlay 移除。
- Applied Memory history：查看 provider turn 冻结的 exact memory context。
- Task overlays：查看 queued/active/stale overlays。
- Shared Memory：查看共享进来的 Team/Organization memory，并在允许时 suggest change。
- Collections：创建 team/organization collection。
- Publish Memory：把 normal sensitivity memory 发布到 collection。
- Conflict review：保留当前或接受 proposed change。
- External sources：push 或 MCP source；支持 sync。
- Retrieval diagnostics：hybrid retrieval search、embedding fallback 信息。
- Memory Intelligence 状态：extraction、automatic recall、intent model、quality benchmark。
- Memory operations：rebuild index、sync knowledge graph、maintenance、workspace sweep。
- Security/backup/retention：AES-256-GCM private storage、key rotation、integrity scan、retention、encrypted backup、verify/restore backup。
- Import/export：JSON、JSONL、dry run import、merge/replace/skip strategy。

## 12. Settings 与 System Details

当前 Settings 分为面向产品的简化设置和高级 System details。

### 12.1 简化 Settings

当前支持：

- Ready to work 状态。
- 模型连接状态入口。
- Machine/runtime readiness 入口。
- Autonomy policy：review_first、assisted、autopilot。
- 进入高级 Build settings。

### 12.2 System Details

当前支持：

- Desktop Runtime：Docker、services、worker images。
- Refresh、Restart services、Prepare Workers。
- Identity And Workspace：API token、workspace 切换、加密凭据状态。
- Workspace Members：成员列表、角色切换。
- Security Audit：展示审计事件和链校验状态。
- Native Agent Runtime：dispatcher、health、workers、queue、cleanup、reconciliation、containers。
- Planner：provider、fallback、LLM model、registered provider IDs。
- Registry summary：Agent definitions、active Agents、Skills、Templates。

Desktop 中 token 通过主进程和 OS-backed secure storage 保存；浏览器开发模式使用 localStorage。

## 13. Mission/Session 历史记录

Advanced 中仍保留 Mission records 和 Session records：

- 列出 mission/session。
- 支持按 active/archived 等 visibility 展示。
- 选择后打开 Mission Workspace。
- 作为兼容和审计入口保留，不是当前主路径。

Mission Workspace 仍能展示：

- MissionSpec。
- route/template 信息。
- work packages。
- checkpoints。
- outputs。
- output history。
- delivery trace。
- runtime graph。
- mission inspector、evidence、artifacts、patches。

## 14. 全局交互能力

当前 Studio 还具备以下横向能力：

- Command Palette：搜索命令、missions、sessions，支持快速跳转和刷新。
- Feedback Center：展示成功、警告、错误等反馈，支持 dismiss。
- 通用确认对话框：支持 warning/error/info、detail、输入备注和多按钮响应。
- Resource 状态：loading、stale、error、empty 的统一展示。
- 响应式布局：Task 工作台有窄屏堆叠和右栏收起/调整宽度逻辑。
- SSE/stream：Session conversation stream、runtime supervision polling、Agent event stream。

## 15. 验证与本地运行

Studio 是 dependency-light 的静态前端，由 Node server 代理 same-origin `/api/*` 到 API Gateway。

常用命令：

```bash
cd apps/studio
npm run dev
npm run check
npm run visual:chrome
npm run visual:conversation
npm run check:runtime-graph
npm run visual:runtime-graph
npm run visual:workflow
npm run visual:matrix
```

默认地址：

```text
http://127.0.0.1:5174
```

默认 API Gateway：

```text
MY_MATE_API_GATEWAY_BASE_URL=http://127.0.0.1:4030
```

## 16. 当前已知边界

以下限制来自当前 README、handoff 文档和源码表现：

- Published templates 在 Studio 中只读。
- Workflow authoring 已有 canvas、节点、边、inspector、zoom、undo/redo；但 live edge preview、marquee selection 等仍不是完整设计工具级体验。
- 拖放本地上下文目前保存 metadata reference，浏览器安全限制下不等于任意读取本地文件路径或内容。
- Planner preview 和 DAG draft 仍需要人类确认，不会自动保存或发布。
- Planner 输出使用 structured validation 分组 warning；最终 schema validation 仍由 control-plane 在 save/publish 时执行。
- Registry enforced governance 下，受保护 mutation 会先进入 proposal；approval 和 apply 是分离动作。
- Task-owned static Preview 已接入；监督式开发服务器 Preview `TW-05` 尚未作为当前功能完成。
- Studio 当前大量能力依赖 Control Plane、Desktop host、API Gateway、Runtime Worker 的服务状态；前端入口存在不代表脱离后端即可完整运行。

## 17. 一句话总结

当前 Studio 已经覆盖“从对话创建任务，到 DAG/Agent 执行监督，再到文件变更审核、Preview、Memory、定时任务、模型/MCP/Skill/Agent 治理和运行观测”的完整桌面工作台骨架。下一步重点不应再是补一个孤立入口，而是把这些入口在 clean baseline 下按 Task 主线验收：对话、proposal、执行、workspace 写入、preview、inbox 决策和最终交付物必须能在同一条真实任务链路中稳定闭环。
