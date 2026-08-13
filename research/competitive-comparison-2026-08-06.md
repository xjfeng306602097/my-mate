# 对照组调研汇总：Linear / Hermes / 同类工具 vs my-mate 任务看板设计

> 调研日期：2026-08-06 · 三组独立调研 Agent 并行作业
> 分报告：Linear → `docs/linear-agent-kanban-research.md`；同类全景 → `docs/competitive-research/agent-taskboard-landscape-2026-08-06.md`；Hermes 报告要点已并入本文
> 结论先行：**Linear 没有同样功能（它是协作协议，不是执行控制面）；Hermes 有同样功能且工程成熟度超出预期（它是我们最接近的对标物）。**

---

## 一、直接回答：两家有没有同样的功能？

### Linear —— 没有（但有相邻能力，且定义了协作协议的事实标准）

- Linear 2025-05 起把 Agent 做成工作区一等用户（Linear for Agents），可指派 issue、@mention 触发、评论回流，2026-03 推出自研 Linear Agent，2026-07 推出 Loops 定时自动化。
- 但核心模型是**"人委派、Agent 响应"（push）**：没有 Agent 自动从队列捞任务的认领机制；**没有"必须人审核才能 Done"的硬门**（技术上 Agent 有权改任何状态，人审靠"人保留 assignee + Draft PR 人工合并"的软约束）；状态机可自定义但无审批语义。
- Linear 官方 best practices 自己承认：自动化委派的 issue 应留在 Triage 由人处理——**强制人审是它的留白区，恰是我们的设计区**。
- 评论回流（AgentSession / AgentActivity / prompted webhook）做得最好，是该项的对标对象而非差异点。

### Hermes（Nous Research Hermes Agent 内置 Kanban）—— 有，且是最接近的对标物

考证确认：视频评论"这个就是 hermes 里的 kanban"指 **NousResearch/hermes-agent 的 Kanban 功能**（v0.12 引入，活跃迭代中），与评论描述的"父子关系理不清会一直阻塞"精确吻合。

它已有的（= 与我们设计重合）：

- 七态状态机：`triage → todo → ready → running → done / archived`，旁路 `blocked`
- **triage 列官方定位就是"粗略想法的停车列"** = 我们的积压池
- **Dispatcher 每 60 秒 tick**：回收过期认领、回收崩溃 Worker（PID 检测）、依赖已满足的 todo 自动提升 ready、**CAS 原子认领**、spawn Worker——这就是我们"Agent 定时巡回 + 乐观锁认领"的完整实现版
- **结构化交接**：父任务完成写 summary/metadata，直接注入下游 Worker 上下文（不靠翻评论）
- 父子/依赖引擎：扇入扇出、**循环依赖服务端拒绝**、熔断器（默认连挂 2 次自动 blocked）、respawn 守卫
- 每次尝试 `task_runs` 独立一行 + `task_events` 审计表 = 我们 IssueRun + Activity 的已有实现
- 评论是一等输入：Worker 启动必读完整评论线程

它没有 / 刻意不做的（= 我们的差异化空间）：

- **不强制人审验收**：Worker 自己 `kanban_complete` 即 done，官方明确"治理门控在范围之外"（其 Codex Lane 设计成强制阻塞等审，但 PR 被关闭、实现未完成）
- 无外部源同步（无 GitHub issue 入池）
- 无内容信任分级概念
- 多 Board 隔离但无 workspace 级租户/权限矩阵概念

## 二、统一对照表

| 能力维度 | my-mate 设计 v1 | dashi-taskboard | Linear | Hermes Kanban | Vibe Kanban | Copilot coding agent |
|---|---|---|---|---|---|---|
| 看板状态机 | ✅ 七态五列 | ✅ 六态 | ⚠️ 可自定义无审批语义 | ✅ 七态 | ✅ 四态 | ✅ issue→PR→review |
| 积压池/想法暂存 | ✅ backlog 一级概念 | ✅ 有 | ⚠️ Triage（准入审查语义） | ✅ triage 停车列 | ⚠️ | ✅ issues 即池 |
| Agent 主动认领（pull） | ✅ 定时巡回+乐观锁 | ✅ 定时捞取 | ❌ 仅指派 | ✅ Dispatcher CAS 认领 | ❌ | ❌ |
| 崩溃/中断恢复 | ⚠️ stale 回卷（v1 有漏洞） | ⚠️ | ❌ | ✅ 过期回收+PID 检测+respawn 守卫 | ❌ | ✅ 云沙箱托管 |
| **人审硬门（仅人可 done）** | ✅ 设计核心 | ✅ Skill 约束 | ❌ 软约束 | ❌ 明确不做 | ⚠️ merge 即审 | ✅ PR review 平台级 |
| 评论回流纠偏 | ✅ 退回必附评论 | ✅ | ✅ 业界最好 | ✅ 必读评论线程 | ✅ 行内评论回发 | ✅ 实时纠偏 |
| 跨会话归因 | ✅ thread_id 归因 | ✅ | ✅ AgentSession | ✅ task_runs | ⚠️ | ✅ PR↔session 署名 |
| 父子/依赖 | ⚠️ 有字段无机理 | ⚠️ | ✅ 成熟 | ✅ 引擎+环拒绝+熔断 | ❌ | ⚠️ sub-issues |
| 并发安全（fencing/CAS） | ⚠️ v1 裸乐观锁 | ⚠️ version | ➖ | ✅ CAS+认领回收 | ➖ | ✅ 平台托管 |
| 外部源同步+安全卡口 | ✅ 设计（v2 待做） | ⚠️ | ⚠️ webhook 自建 | ❌ | ❌ | ➖ |
| 内容信任分级 | ✅ v2 方向（评审共识4） | ❌ | ❌ | ❌ | ❌ | ⚠️ 沙箱防火墙 |

## 三、品类全景要点（来自补充调研，22 个来源）

- 赛道已分化四形态：看板原生编排器（Vibe Kanban 27.7k★ 但**已宣布停更**）、并行执行工作台（Superset 12.8k★、Conductor）、平台内建闭环（GitHub + Copilot，人审门最硬）、Agent 自治看板（saltbo/agent-kanban：Ed25519 身份 + worker 原子认领，但默认由 leader agent 审 merge 而非人）。
- **全场空白点（多方印证）**：①pull 认领仅 2 家实现；②"验收"与"review 完"未分离——**merge ≠ 验收**，独立验收态（可打回、打回评论结构化回流）没人做透；③纠偏轮次不沉淀为一等数据；④积压池→良构任务的前置打磨缺失；⑤任务 DAG 可视化 + 阻塞传播空位。
- 市场时机：Vibe Kanban 停更留下 27k★ 心智真空。

## 四、对 v2 设计修订的影响

**1. Hermes 印证并超前实现了评审共识 2/3 的修法**——CAS 认领、过期回收、熔断死信、循环依赖服务端拒绝、结构化交接（summary/metadata 注入下游），说明 v2 的 lease+fencing+退避+IssueRun 路线是这个品类的正确工程答案，且已有可参照的活样本。

**2. 我们的差异化边界更清晰了**——"强制人审验收门 + 内容信任分级 + 积压池成熟机制 + 跨会话归因"这四点，Linear 留白、Hermes 明确不做、Vibe Kanban 没做透、agent-kanban 用 agent 审代替人审。**没有一家占据"pull 认领 + 独立人验收态 + 结构化纠偏回流"的交集。**

**3. 对"为什么不用 Linear"的正式回答（写入 v2 第 0 章）**：Linear 是 Agent 的"收件箱/桌面"，提供协作协议；它不做认领调度、不做强制人审、不做执行治理。我们要做的是执行控制面的人侧皮肤——两者可集成（Linear 作外部源）而非替代。

**4. 值得抄进 v2 的具体机制**：
- Hermes 的结构化交接（父任务 summary/metadata 注入下游 Worker）→ 对应安全评审的"认领时需求快照"
- Hermes 的熔断器默认参数（连挂 2 次自动 blocked）与 respawn 守卫（配额错误不立刻重启）
- Hermes 的依赖引擎"全部父 done 才提升 ready"+ 环建边即拒 → 对应架构评审 S6 的父子规格
- Linear 的评论回流协议（prompted webhook / AgentActivity 类型枚举）→ 评论-拖回闭环的交互细节
- kandev 的"步骤间 human gate"（多步流水线中插人审点）→ P2 pipeline 方向参考

**5. 评论区质疑的最终裁决**："父子关系理不清会一直阻塞"——**基本属实但有细节修正**：Hermes 的严格阻塞式依赖确实会因父卡失败/拆解不当导致下游永远 todo；熔断 2 次即 blocked 需人工介入也是"卡住"的来源；但循环依赖死锁已不存在（服务端建边即拒）。"简单任务用不上"——Hermes 官方自己承认并划界。这印证了评审共识 5（父子依赖缓做）与产品评审"任务密度门槛"的写入必要性。

## 五、来源索引

- Linear：`docs/linear-agent-kanban-research.md`（12 条官方来源，changelog 均带日期）
- Hermes：官方文档 hermes-agent.nousresearch.com（kanban 参考 + 教程）、GitHub NousResearch/hermes-agent、中文社区教程 6 篇（2026-04 ~ 2026-07）
- 同类全景：`docs/competitive-research/agent-taskboard-landscape-2026-08-06.md`（22 条来源，star 数为 2026-08-06 API 实时值）
