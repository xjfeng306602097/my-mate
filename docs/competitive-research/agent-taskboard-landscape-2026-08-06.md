# 竞品调研：用看板管理 AI 编程 Agent（对照组补全）

- 调研日期：2026-08-06
- star 数等量化数据均为 2026-08-06 经 GitHub API 实时拉取
- 调研目的：为自研「任务看板」（人放任务 → Agent 认领执行 → 人验收 → 评论纠偏回流）补全竞品对照组

## 1. 品类综述：2026 年的格局

「管理 AI 编码 Agent 的看板/编排面」在 2026 年已分化为四种形态：

1. **看板原生的编排器（Kanban-first）**：任务是头等公民，看板列即状态机，执行面（worktree/终端/diff）挂在任务后面。代表：Vibe Kanban（27.7k★，但官方已宣布停更维护，转向社区化）、kandev、agent-kanban、Nimbalyst（Crystal 的继任者）、octomux 等一长串新秀（见 awesome-agent-orchestrators 清单）。
2. **并行执行工作台（Fleet/Terminal-first）**：本质是多 Agent 终端 + diff 审查面，worktree 隔离是核心卖点，「看板」弱化为会话列表。代表：Superset（12.8k★，YC P26）、Conductor（Melty Labs，闭源 Mac 应用，已上云）。
3. **平台内建的任务分派闭环（Vendor agent + 项目管理套件）**：GitHub Issues/Projects + Copilot coding agent 是最成熟样本——assign issue → 云端沙箱执行 → draft PR → 人 review → 合并，且 2025-11 GA 了 Mission Control 统一任务追踪/实时纠偏面板。同类还有 Devin Desktop 的 Agent Command Center（2026-06 Windsurf 改名而来，看板列 = in progress / blocked / ready for review）。
4. **Agent 原生自治看板（Agent-first）**：Agent 不是被执行的资源，而是看板的一等成员——有加密身份、能建任务、派活、互相 review、自己认领任务。代表：saltbo/agent-kanban。这是与「Agent 主动认领」设计最接近的样本。

两个重要的市场信号：

- **Vibe Kanban 停更**（README 顶部公告 "Vibe Kanban is sunsetting"，最后一次代码提交 2026-04-24），留下了开源看板编排器的空位，社区 forks 与新项目（kandev、Nimbalyst、octomux 等）正在分食。
- **基础设施下沉**：Claude Code v2.1.49（2026-02-19）原生支持 `claude --worktree`；worktree 隔离已从「产品卖点」变成「行业默认值」，差异化竞争转向任务模型、人审流与归因。

## 2. 工具简档

### 2.1 Vibe Kanban（重点）

- 仓库：[BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban)；官网 [vibekanban.com](https://www.vibekanban.com/)
- 开源：Apache-2.0；Rust 后端 + React 前端；**27,683★ / 2,941 forks（2026-08-06，GitHub API）**
- ⚠️ **停更中**：README 公告 "Vibe Kanban is sunsetting"，商业产品下线、转向社区维护；最后 push 2026-04-24。
- 核心机制（来自 README/官网）：
  - **Plan with kanban issues**：看板 issue 规划、排优先级、指派（可团队共享，有 Cloud/自托管版）。
  - **Run agents in workspaces**：每个任务创建 workspace = 独立分支 + git worktree + 终端 + dev server，并行/顺序编排。
  - **Review diffs + inline comments**：在 diff 上留行内评论，**评论直接回发给 agent 让其迭代**——这是对照组里最接近「评论纠偏回流」的实现。
  - **PR + merge**：一键开 PR（AI 生成描述），在 GitHub review、合并。
  - 内置浏览器（devtools/inspect/设备模拟）做预览验收。
- 任务状态流：看板列 Planning → In Progress → In Review → Done（AI-Knowledge wiki 整理）。
- 支持 agent（10+）：Claude Code、Codex、Gemini CLI、GitHub Copilot、Amp、Cursor、OpenCode、Droid（Factory）、CCR、Qwen Code；提供 MCP server 供 agent 读板。
- 认领模式：**人建任务、人派活**（push 模型）；agent 可经 MCP 感知任务但不主动认领。
- 与 dashi-taskboard 的异同：两者都是「看板 + 状态机 + 人确认 done」；差异在于 dashi-taskboard 的人审门更硬（Skill 约束 agent 只能在用户明确验收后才移 done，且对话归因到 Codex thread ID），Vibe Kanban 强在执行面（worktree/dev server/预览/PR）与多 agent 广度。

### 2.2 Superset

- 仓库：[superset-sh/superset](https://github.com/superset-sh/superset)；官网 [superset.sh](https://superset.sh)；[Launch YC（YC P26）](https://www.ycombinator.com/launches/QWj-superset-the-open-source-ide-for-the-ai-agents-era)
- 开源：**source-available（Elastic License 2.0，非 OSI）**；TypeScript/Electron；**12,793★（2026-08-06，GitHub API）**；2025-10 创建，5 个月破万星。
- 核心机制：terminal-first 桌面 IDE（macOS）；每个任务自动建分支 + worktree + 跑 setup/teardown 脚本（数据库分支、Docker、env 注入）；内置终端阵列、diff 查看器、编辑器跳转；agent 状态监控 + 完成/需介入通知。
- 支持 agent：**任意 CLI agent**（Claude Code、Codex CLI、Gemini CLI、Cursor Agent、Copilot CLI、OpenCode、Amp……）。
- 定位差异：**没有看板状态机**——它管的是「会话 fleet」而非「任务生命周期」；review 靠 diff 查看器，merge/PR 交还给用户自己的流程；无结构化评论回流（纠偏 = 在终端里继续说）。

### 2.3 Conductor

- 官网：[conductor.build](https://conductor.build)；Melty Labs 出品（YC S24，前身是开源 AI 编辑器 Melty）。
- 开源：**闭源**，Mac 桌面应用（免费，自付 API 成本）。
- 核心机制：指向 GitHub repo → 创建 workspace（每个 = 独立 worktree）→ 并行跑 agent；**Checkpoints**（自动快照可回滚）、Spotlight testing（把变更同步回主 repo 测试）、**多模型 race 模式**（同一 prompt 给 Claude 和 Codex 分别跑、对比 diff 选优）；Linear/GitHub 集成。
- 2026 年演进：已推出 **Conductor Cloud**（每个 agent 一个隔离 microVM，秒级启动、可跑数小时）、**multiplayer**（分享 workspace 链接、多人实时协同 prompt）、移动端 + API。底层跑 Claude Code、Codex、Cursor、OpenCode 四家第一方 agent。
- 任务模型：workspace 生命周期（active/archived），无看板列；人审 = 看 diff → merge；纠偏 = workspace 内继续对话。安全姿态曾被 HN 质疑（全 repo 读写权限），后补了细粒度 GitHub App 权限与本地 git/gh 认证。

### 2.4 GitHub Projects + Copilot coding agent

- 官方：[Assigning and completing issues with coding agent（GitHub Blog, 2025-06）](https://github.blog/ai-and-ml/github-copilot/assigning-and-completing-issues-with-coding-agent-in-github-copilot/)、[Mission Control GA（community discussion, 2025-11）](https://github.com/orgs/community/discussions/177791)、[API 指派（2025-12）](https://github.blog/changelog/2025-12-03-assign-issues-to-copilot-using-the-api/)、[Raycast 指派（2026-02）](https://github.blog/changelog/2026-02-17-assign-issues-to-copilot-coding-agent-from-raycast/)、[Azure Boards 指派](https://github.blog/changelog/2025-09-18-assign-azure-boards-work-items-to-copilot-coding-agent-in-public-preview/)
- 开源：闭源商业（Copilot Pro+/Enterprise）。
- 核心机制：把 issue assign 给 Copilot（UI/API/Actions/Raycast/Azure Boards 均可触发）→ Copilot 在 **GitHub Actions 驱动的云端沙箱**（带防火墙）里规划、写码、跑测试 → 开 **draft PR** 并请求人 review → 人通过 PR 评论或 Mission Control 聊天输入**实时纠偏**（当前 tool call 结束即采纳，不再需要 @copilot 评论链）→ 人合并。
- 看板面：GitHub Projects 原生看板（自定义列/自动化）+ **Mission Control**（2025-11 GA：统一分派、追踪、驾驶 agent 任务的单 pane 视图，session 日志与 diff 并排）。
- 人审门最硬：PR review + branch protection 是平台级强制；跨会话归因天然（PR ↔ issue ↔ session log ↔ commit 署名）。短板：只有 Copilot 一家 agent；任务模型完全等于 issue 模型，没有「认领」概念（纯指派）。

### 2.5 saltbo/agent-kanban（补充样本①：Agent-first 自治看板）

- 仓库：[saltbo/agent-kanban](https://github.com/saltbo/agent-kanban)；官网 agent-kanban.dev
- 开源：**FSL-1.1-ALv2**（功能源码许可，两年后转 Apache-2.0）；TypeScript（Hono + React + D1/SQLite）；**434★（2026-08-06，GitHub API）**；2026-03 创建。
- 核心机制（与自研目标最接近的样本）：
  - **Agent 是一等成员**：每个 agent 有 Ed25519 加密身份/JWT/指纹头像，身份贯穿任务认领、git commit、PR 签名。
  - **Leader/Worker 分工**：Leader agent（跑在 Claude Code/Codex 等 runtime 里）拆目标、建板、派活；daemon 轮询派 worker，**每个 worker 一个 worktree**；worker **主动 claim 任务**（D1 批量操作保证原子认领、无竞态）。
  - 任务状态机：**Todo → In Progress → In Review → Done**；agent 生命周期 idle → working → offline（2h 不活跃自动离线）。
  - **闭环自动化**：worker 开 PR → leader agent review 并合并 → **daemon 检测到 merge 自动把任务置 Done**。
  - 支持子任务（agent 自建）、`depends_on` 依赖（带环检测）、多 repo 一板、人↔agent 任务内聊天、角色化技能加载。
  - 人的角色：看板查看、聊天、reject/complete 任务、管理板/repo/agent。**注意：默认流程里 review/merge 是 leader agent 做的，人审是可选项而非硬门**——这是它与「人验收才算完成」的关键差异。

### 2.6 kandev（补充样本②：看板原生 + 多步工作流人审门）

- 仓库：[kdlbs/kandev](https://github.com/kdlbs/kandev)；官网 kandev.ai
- 开源：**AGPL-3.0**；Go + Next.js；**549★（2026-08-06，GitHub API）**；2026-01 创建，活跃开发中。
- 核心机制：拖拽看板 + 自定义列 + 工作流自动化；**多步 agentic 流水线**——每个步骤可用不同 agent（如 Opus 设计 → Sonnet 实现 → GPT 审查），**步骤间可插人审门（human gates）**；执行后端可选本机/Docker/SSH/云 executor；agent 可派生 sub-task 并断点续跑；内置终端、LSP 编辑器、git 变更面板、内嵌 vscode；可从外部 issue tracker 拉任务进板、关联 PR。
- 多 agent 广度全场最大（20+：Claude Code、Codex、Copilot、Gemini CLI、Amp、Auggie、OpenCode、Cursor、Devin、Qwen、Factory Droid、Kimi、Kiro、Qoder、Trae、Grok 等）。自托管、无遥测。

### 2.7 简略带过（格局参考）

- **Devin Desktop（原 Windsurf）Agent Command Center**：2026-06 上线，看板列 = in progress / blocked / ready for review，local + cloud agent 同板，Spaces 把会话/PR/文件/上下文按任务聚合；ACP 协议接入第三方 agent。闭源商业。[docs.devin.ai](https://docs.devin.ai/desktop/agent-command-center)
- **Nimbalyst**（Crystal 继任）：并行 worktree 会话 + 看板 + 可视化编辑。[nimbalyst.com/crystal](https://nimbalyst.com/crystal/)
- **awesome-agent-orchestrators**：该品类维护最全的清单（jean、mux、octomux、Ouijit、diri、Fletch、Garcon 等数十个）。[github.com/andyrewlee/awesome-agent-orchestrators](https://github.com/andyrewlee/awesome-agent-orchestrators)
- **Claude Code 原生**：v2.1.49（2026-02-19）内建 `claude --worktree`；另有实验性 Agent Teams。基础设施层，无任务看板。

## 3. 横向对比表（工具 × 十维度）

| 维度 | Vibe Kanban | Superset | Conductor | Copilot coding agent | agent-kanban | kandev |
|---|---|---|---|---|---|---|
| a. 看板/状态机 | ✅ Planning→In Progress→In Review→Done | ⚠️ 无看板，仅会话状态 | ⚠️ workspace 生命周期，无列 | ✅ issue→draft PR→review→merge + Projects 看板 | ✅ Todo→In Progress→In Review→Done（+agent 三态） | ✅ 自定义列 + 自动化 |
| b. 执行隔离 | ✅ git worktree | ✅ worktree + setup 脚本/Docker/DB 分支 | ✅ worktree；云端 microVM | ✅ Actions 云沙箱 + 防火墙 | ✅ worktree（daemon 派发） | ✅ 本机/Docker/SSH/云 executor |
| c. 认领 vs 指派 | ❌ 人指派（agent 可经 MCP 读板） | ❌ 人指派 | ❌ 人指派 | ❌ 指派（assign issue） | ✅ **worker 原子认领** + leader 指派 | ⚠️ 指派 + 流水线自动流转 |
| d. 人审门 | ✅ review diff 后人才 merge/置 Done | ⚠️ diff 查看器，无强制门 | ⚠️ 看 diff 再 merge，无强制门 | ✅ PR review + branch protection 平台级强制 | ⚠️ **默认 leader agent 审**，人可 reject/complete | ✅ 流水线步骤间可插 human gate |
| e. 评论纠偏回流 | ✅ diff 行内评论直发 agent 迭代 | ❌ 只能终端介入 | ⚠️ workspace 内对话 | ✅ PR 评论 + Mission Control 实时纠偏 | ⚠️ 任务内人↔agent 聊天 + reject | ⚠️ review 面板反馈，深度待验证 |
| f. 跨会话归因 | ⚠️ workspace 绑定任务、对话留存 | ⚠️ 会话监控 | ⚠️ checkpoints/历史 | ✅ PR↔issue↔session log↔commit 署名 | ✅ **Ed25519 身份贯穿 commit/PR/任务** | ⚠️ 任务关联会话/PR |
| g. 积压池/想法暂存 | ✅ kanban issues 规划排序 | ❌ | ⚠️ 靠 Linear/GitHub 集成导入 | ✅ issues 即积压池 | ⚠️ Todo 列即池 | ✅ 外部 tracker 拉取 |
| h. 父子任务/依赖 | ❌ 未见 | ❌ | ❌ | ⚠️ sub-issues（通用能力） | ✅ 子任务 + depends_on + 环检测 | ✅ agent 派生 sub-task |
| i. 多 agent 广度 | ✅ 10+ | ✅ 任意 CLI | ⚠️ 4 家第一方 | ❌ 仅 Copilot | ✅ 多 runtime + ACP | ✅ 20+，全场最大 |
| j. 开源 + star | Apache-2.0，27.7k★（停更中） | ELv2 source-available，12.8k★ | 闭源免费 | 闭源商业 | FSL-1.1（2 年转 Apache），434★ | AGPL-3.0，549★ |

（✅=有 ⚠️=部分/变体 ❌=无；star 为 2026-08-06 GitHub API 值）

## 4. 对「自研任务看板」的启示

**共性设计（已是入场券，不是差异化）：**

1. **任务 ↔ 隔离执行单元 1:1 绑定**：worktree 是事实标准（Claude Code 已原生支持），云端产品用 microVM/Actions 沙箱。每个任务 = 一个分支 + 一个工作目录 + 一个终端/会话。
2. **状态机收敛于四列**：Todo / In Progress / In Review / Done，「In Review」是人审门的驻点——所有产品都把「人」定位为瓶颈与新核心（Vibe Kanban 官网 slogan 直接是 "Your engineering bottleneck has shifted. Accelerate the human planning and review"）。
3. **review 面 = diff + 评论**：评论能否结构化地回发给 agent 形成迭代闭环，是「审得快」的关键杠杆。
4. **agent 无关化（BYO agent）**：开源阵营全部走多 agent 适配（10–20+ 家），锁定单一 agent 的只有平台自家产品（Copilot/Devin）。
5. **完成/需介入通知**：并行 N 个 agent 时，注意力调度比执行更稀缺。

**空白点（没有谁全做到，即差异化机会）：**

1. **「Agent 主动认领」几乎没有主流实现**：只有 agent-kanban 的原子 claim 真正做了 pull 模型，其余全部是人派活的 push 模型。认领 + 能力路由（按角色/技能匹配任务）+ 负载可见，是明确空位。
2. **「人验收」与「review 完」没有分离**：现有工具里 done 的触发器要么是 merge（Copilot/agent-kanban），要么是人拖卡片（Vibe Kanban），要么干脆是 agent 自己（agent-kanban 的 leader merge 自动完成）。**「merge ≠ 验收」**——把验收做成独立状态（带验收清单、可打回、打回评论结构化回流给 agent 重跑）没人做透。dashi-taskboard 的「用户明确确认才 done」已领先半步。
3. **评论纠偏回流的结构化**：Vibe Kanban 的行内评论回发是最好的样本，但纠偏历史不作为任务的归属档案沉淀；Copilot 的实时纠偏强但绑定自家 agent。「纠偏轮次、每轮 diff delta、验收意见」作为任务一等数据，没人做。
4. **跨会话归因**：除 agent-kanban 的加密身份外普遍薄弱——任务重启/换 agent/多轮会话后，「谁做了什么、为什么」基本断链。
5. **积压池 → 可执行任务的「熟了没有」打磨**：看板工具都假设任务已被描述清楚；从模糊想法到 agent 可认领的良构任务（澄清、拆解、依赖标注）这一前置环节全部缺失。
6. **依赖与子图**：只有 agent-kanban（depends_on + 环检测）和 kandev（sub-task）沾边；任务 DAG 可视化 + 阻塞传播是空位。
7. **市场时机**：Vibe Kanban 停更留下 27k★ 量级的用户心智真空，开源看板原生编排器正在重新洗牌，此时入场有承接机会。

**一句话定位建议**：自研看板若把「pull 认领 + 独立验收态 + 结构化纠偏回流 + 跨会话归因」四件事做透，就站在了 Vibe Kanban（review 面）、Copilot（人审门）、agent-kanban（认领/归因）三家各自最强点的交集上——目前无人占据。

## 5. 参考来源

| 来源 | 日期（访问/发布） |
|---|---|
| [BloopAI/vibe-kanban README](https://github.com/BloopAI/vibe-kanban) 及 [GitHub API 仓库元数据](https://api.github.com/repos/BloopAI/vibe-kanban) | 访问 2026-08-06 |
| [vibekanban.com 官网](https://www.vibekanban.com/) | 访问 2026-08-06 |
| [AI-Knowledge wiki: vibe-kanban](https://github.com/frederictriquet/AI-Knowledge/blob/master/wiki/tools/vibe-kanban.md) | 2026-06-10 |
| [Starlog: Vibe Kanban 的 git worktree 策略](https://starlog.is/articles/ai-dev-tools/bloopai-vibe-kanban) | 2026-05-08 |
| [superset-sh/superset GitHub API 元数据](https://api.github.com/repos/superset-sh/superset) | 访问 2026-08-06 |
| [Launch YC: Superset](https://www.ycombinator.com/launches/QWj-superset-the-open-source-ide-for-the-ai-agents-era) | 2026-05-26 |
| [LinkLoot: Superset turns local CLI coding agents into parallel worktree workflows](https://linkloot.io/blog/superset-cli-agent-ide-worktrees) | 2026-05-27 |
| [Paseo: Superset alternative 页（ELv2 许可佐证）](https://paseo.sh/alternatives/superset) | 访问 2026-08-06 |
| [conductor.build 官网](https://conductor.build) | 访问 2026-08-06 |
| [madewithlove: Conductor 实测](https://madewithlove.com/blog/conductor-running-multiple-ai-coding-agents-in-parallel/) | 2026-03-24 |
| [CodePick: Conductor.build 介绍](https://codepick.dev/en/guides/conductor-build-intro/) | 2026-05-16 |
| [GitHub Blog: Assigning and completing issues with coding agent](https://github.blog/ai-and-ml/github-copilot/assigning-and-completing-issues-with-coding-agent-in-github-copilot/) | 2025-06-06 |
| [GitHub community: Mission Control GA](https://github.com/orgs/community/discussions/177791) | 2025-11-07 |
| [GitHub Blog: Assign issues to Copilot using the API](https://github.blog/changelog/2025-12-03-assign-issues-to-copilot-using-the-api/) | 2025-12-03 |
| [GitHub Blog: Assign issues to Copilot from Raycast](https://github.blog/changelog/2026-02-17-assign-issues-to-copilot-coding-agent-from-raycast/) | 2026-02-17 |
| [GitHub Blog: Assign Azure Boards work items to Copilot](https://github.blog/changelog/2025-09-18-assign-azure-boards-work-items-to-copilot-coding-agent-in-public-preview/) | 2025-09-18 |
| [saltbo/agent-kanban README](https://github.com/saltbo/agent-kanban) 及 [API 元数据](https://api.github.com/repos/saltbo/agent-kanban) | 访问 2026-08-06 |
| [kdlbs/kandev README](https://github.com/kdlbs/kandev) 及 [API 元数据](https://api.github.com/repos/kdlbs/kandev) | 访问 2026-08-06 |
| [andyrewlee/awesome-agent-orchestrators](https://github.com/andyrewlee/awesome-agent-orchestrators) | 2026-01-20 |
| [Devin docs: Agent Command Center](https://docs.devin.ai/desktop/agent-command-center) | 2026-07-30 |
| [Vynula: Windsurf 改名 Devin Desktop](https://vynula.com/windsurf-ai-explained/) | 2026-08-02 |
| [Nimbalyst: Crystal 继任说明](https://nimbalyst.com/crystal/) | 访问 2026-08-06 |
| [verdent.ai: Claude Code 原生 worktree（v2.1.49）](https://www.verdent.ai/ko/guides/claude-code-worktree-setup-guide) | 2026-02-26 |
