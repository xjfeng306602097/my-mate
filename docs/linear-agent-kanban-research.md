# Linear「AI Agent 任务看板」能力竞品调研

调研日期：2026-08-06 ｜ 信息源以 linear.app 官方 docs/changelog/developers 为主

## 1. Linear Agent 能力总览

Linear 在 2025–2026 年完成了从「项目管理工具」到「人机混合协作平台」的演进：Agent 是工作区的一等公民（app user），可以被指派 issue、被 @mention、发评论、维护会话状态；但**执行权、审核权仍在人手里**——人被委派后仍是 issue 的 primary assignee/owner，代码类产出以 Draft PR 形式交付，由人 review 并合并。Linear 自身不做通用的 Agent 执行控制面，而是提供协作协议（AgentSession/AgentActivity/webhook/GraphQL API）让第三方或自建 Agent「住进」Linear。

**发布时间线**

| 时间 | 事件 |
|---|---|
| 2025-05-20 | Linear for Agents 发布：Agent 成为一等用户，首批 Devin / ChatPRD / Codegen，同步开放 Agent API |
| 2025-08-21 | Cursor background agents 集成上线 |
| 2026-03-24 | Linear Agent（自研内置 Agent）发布，public beta，全计划可用 |
| 2026-04-23 | Linear Agent 支持 MCP |
| 2026-05-14 | Code Intelligence（读代码库） |
| 2026-06-11 | Coding sessions：Linear Agent 用 Claude Code / Codex 直接写代码、出 Draft PR |
| 2026-07-20 | Loops：定时/事件触发的自动化 Agent 工作流 |
| 2026-07-30 | GitHub Copilot cloud agent for Linear GA |

## 2. 十项清单逐项结论

| # | 检查项 | 结论 | 证据与来源 |
|---|---|---|---|
| 1 | 是否支持把 issue 指派给 AI Agent | **有** | Linear for Agents（2025-05-20）：Agent 是 first-class user，可指派、可加入 team/project、可 @mention；首批 Devin/ChatPRD/Codegen，后续 Cursor（2025-08）、Copilot（2026-07 GA）、Sentry、Warp、Factory 等；2026-03 起还有自研 Linear Agent。可自建 Agent（Agent API，OAuth actor=app）。来源：changelog 2025-05-20、2025-08-21、2026-03-24 |
| 2 | 被指派后自动干活？自动认领？移动状态？ | **部分** | 核心是**被动委派**：assign = delegate，触发 AgentSession webhook（created action），Agent 收到后开干。没有「Agent 自己从队列捞任务」的原生机制；近似能力：Triage 自动化/Loops 可自动把进入 Triage 的 issue 委派给 Agent（coding sessions 官方用例："Automatically fix incoming issues in Triage"）；Agent 也可通过 `agentSessionCreateOnIssue/OnComment` 主动开会话。Agent 可以移动状态：官方 best practices 要求 Agent 开工时把 issue 移到第一个 `started` 状态。来源：developers/agent-interaction、developers/agent-best-practices、docs/coding-sessions |
| 3 | 人审门（review gate）？Agent 能否自己置 Done | **无（原生审批门），靠软约束** | Linear 没有「Agent 完成必须人批准才能 Done」的内置状态/审批门。替代设计：①委派不转移所有权，**人始终是 primary assignee**；②代码交付物是 **Draft PR，人 review 后手动 merge**（"which you can check yourself before requesting review. Once approved, merge your PR directly from Linear"）；③best practices 建议自动化委派的 issue 留在 Triage，由人决定后续。技术上 Agent 有权限改工作流状态（包括 completed），没有强制拦截。来源：docs/agents-in-linear、docs/coding-sessions、developers/agent-best-practices |
| 4 | 评论 @agent 触发/纠偏 | **有，一等机制** | @mention Agent 即创建 AgentSession 并发 webhook；会话内追加评论产生 `prompted` action webhook，作为 follow-up prompt 注入会话历史；Agent 以 AgentActivity（thought/action/elicitation/response/error）回流，response 自动生成评论。Cursor 集成明确支持 "continue prompting by commenting on the issue"。来源：developers/agent-interaction、changelog 2025-08-21 |
| 5 | Triage vs 积压池 | **部分等同** | Triage 是团队收件箱：集成/外团队创建的 issue 先落 Triage，默认排除在正常视图之外，可 accept / decline / mark duplicate / **snooze（暂存，择期或有新活动时回来）**；Triage Rules/Intelligence 可自动路由。语义是「准入审查+路由」而非「不成熟想法孵化池」，但 snooze + 滞留 Triage 可实现「暂存不执行」。来源：docs/triage |
| 6 | 父子任务/依赖 | **有，成熟** | Parent/sub-issues（子任务继承 team/priority/project，支持父子自动联动关闭）；issue relations：blocking / blocked by / related / duplicate；另有项目级 dependencies。来源：docs/parent-and-sub-issues、docs/issue-relations、docs/project-dependencies |
| 7 | API/Webhook 开放度（能否自建完整闭环） | **有，足够构建完整闭环** | 完整 GraphQL API + 多类 webhook（AgentSessionEvent、AppUserNotification、PermissionChange、通用 issue/comment webhook）+ OAuth actor=app + 主动建会话 mutation + externalUrls 回链外部 dashboard。第三方可实现「监听新 issue → 自动认领执行 → 回流活动 → 改状态 → 挂 PR」全链路；官方 best practices 文档即在教第三方这么做。来源：developers/agents、developers/agent-interaction、developers/agent-best-practices |
| 8 | 状态机可自定义程度 | **部分** | 每个 team 可自定义 workflow states（增删改名，如 In Review、Ready to Merge），但 state **type 固定**（triage/backlog/unstarted/started/completed/canceled）；状态本身无权限语义，没有「进入某状态需审批」的机制；Git 自动化可在 PR open/merge 时自动迁移状态。来源：docs/configuring-workflows |
| 9 | 定价/可用性 | **部分付费墙** | 第三方 Agent 集成（Linear for Agents）随工作区可用；Linear Agent 本体 public beta、全计划免费（GA 后聊天功能留在 seat 价格内）；Automations 与 Code Intelligence 限 Business/Enterprise；Coding sessions 限 Basic/Business/Enterprise 且消耗 AI credits（用量计费）。来源：changelog 2026-03-24、docs/coding-sessions、docs/triage |
| 10 | 定位 | **任务管理工具 + Agent 协作入口，非执行控制面** | Linear 官方定位是人机协作的「场所」：AIG（Agent Interaction Guidelines）定义 Agent 应原生住进平台、即时反馈、明确身份；执行发生在第三方 Agent 环境或 Linear 托管的 coding sandbox（仅限编码场景）；不做通用 Agent 编排、并发执行治理、跨任务调度。来源：developers/aig、changelog 2025-05-20 |

## 3. 与「Agent 任务看板」的差距分析

- **自动认领**：Linear 的交互模型是「人委派、Agent 响应」，没有 Agent 从 backlog 队列自主捞任务的原生语义。Triage automation / Loops 只能做到「按规则自动委派」，认领策略（优先级、能力匹配、并发限额）要自建。我们设计的「Agent 自动认领执行」在 Linear 里属于用户基于 API 自建的扩展层。
- **人审门**：Linear 用「人保留 assignee + Draft PR 人工 merge」做软审核，没有状态机级别的强制审批门；Agent 在权限上可以直接把 issue 置 Done，全靠最佳实践自觉。对「必须人审核才能 done」的硬性治理诉求，Linear 没有现成答案。
- **评论回流**：这一项 Linear 已完整覆盖且做得最好——评论即 prompt（`prompted` webhook）、AgentActivity 冻结快照回流、elicitation 反问机制。我们的「评论回流为 Agent 输入」与 Linear 同构，可直接对标其协议设计。
- **跨会话归因**：AgentSession/AgentActivity 提供单 issue 内的执行轨迹与身份归因（Agent 是独立 app user，活动不可抵赖）；但缺少跨 issue、跨 Agent 的全局执行视图、成本/成功率审计、以及「哪次人审修改了什么」的归因链。

## 4. 结论

**Linear 不能替代「Agent 控制平台的任务看板」，但它定义了人机协作协议的事实标准。** Linear 的边界在于：它是 Agent 的「桌面/收件箱」，不是 Agent 的「调度器/治理层」——执行、编排、认领策略、强制审核、跨任务归因都不在其产品范围内（自建者需用其 API 自行实现）。对我们的启示：①评论↔会话的回流协议（AgentSession/AgentActivity）值得直接借鉴；②「人保留 ownership、Agent 是 delegate」的权责模型与我们的「人审门」互补——我们把 Linear 的软约束做成硬门即为差异化；③Linear 官方 best practices 已承认自动化委派需人介入（留在 Triage 由人 action），说明强制人审是其留白区。

## 5. 参考来源

- Linear for Agents 发布（2025-05-20）：https://linear.app/changelog/2025-05-20-linear-for-agents
- AI Agents 文档：https://linear.app/docs/agents-in-linear
- Agent Interaction Guidelines：https://linear.app/developers/aig
- Agent 开发指南（会话/活动/webhook，页面更新至 2026-01）：https://linear.app/developers/agent-interaction
- Agent 最佳实践：https://linear.app/developers/agent-best-practices
- Agents 入门：https://linear.app/developers/agents
- Cursor background agents（2025-08-21）：https://linear.app/changelog/2025-08-21-cursor-agent
- Introducing Linear Agent（2026-03-24）：https://linear.app/changelog/2026-03-24-introducing-linear-agent
- Linear Agent 文档：https://linear.app/docs/linear-agent
- Coding sessions 发布（2026-06-11）：https://linear.app/changelog/2026-06-11-coding-sessions
- Coding sessions 文档：https://linear.app/docs/coding-sessions
- Introducing Loops（2026-07-20）：https://linear.app/now/introducing-loops
- Triage 文档：https://linear.app/docs/triage
- 父子 issue 文档：https://linear.app/docs/parent-and-sub-issues
- Issue relations 文档：https://linear.app/docs/issue-relations
- 工作流状态配置：https://linear.app/docs/configuring-workflows
- Copilot cloud agent for Linear GA（2026-07-30，第三方报道）：https://linkloot.io/blog/github-copilot-cloud-agent-linear-ga
