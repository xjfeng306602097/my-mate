# My Mate vs 主流 Harness：评分与差距裁决包

日期：2026-09-22
工作区：`C:\project\my-mate`（未提交状态）
前序：[131](./131-harness-completeness-review-2026-09-18.md) · [132](./132-implementation-review-2026-09-21.md) · [133](./133-harness-comparison-update-2026-09-21.md)

> **2026-09-22 复核更正：** 本文保留为 Fable 原始主张。Windows 宿主复核已确认：真实防火墙脚本及启动接线存在，跨轮/轮内上下文压缩存在，执行分类已有集中映射，Codex CLI 并非闭源；DeepSeek Harness 的 AppContainer 关键词也不能证明采用该实现。故下文 59.6 / 62.2 / 83.4 及“补两项即可同档”的比较结论不再作为有效裁决。更正依据、实际复现的问题和优化顺序见 [135：评分复核与后续优化](./135-harness-scorecard-adjudication-response-2026-09-22.md)。

---

## §0 这份文档是什么

**读者：一个没有本次会话上下文的评审 agent。**

本文件是**自包含**的：所有结论都带 `文件:行号` 或可复跑的命令输出，不依赖任何会话历史。

**请把它当作一份待质疑的主张，不是结论。** §7 列出了我自己认为最站不住的几个判分，§6 给了逐条复验命令。如果复验结果与本文冲突，**以复验为准**。

评分是**判断**，不是测量。尺子在 §3，公开可改；换权重就会换结论，这是设计如此。

---

## §1 取证方法与可信度分级

| 对象 | 取证方式 | 可信度 |
|---|---|:--:|
| **My Mate** | 本地源码实测 + 命令输出 | **高** |
| **DeepSeek Harness** | 本地源码实测（`C:\project\deepseek-harness`，49 包） | **高** |
| **Codex CLI** | 官方文档实查（`learn.chatgpt.com/docs/config-file/config-basic`；`developers.openai.com/codex/local-config` 已 302 迁此）。闭源，无法读实现 | **中**（文档≠实现） |
| **Hermes Agent** | **本轮未取证**——上轮用的本地解压源码已不在盘上 | **不打分** |

> Hermes 在 131 里有数据（Python 1,570,886 行 / MIT），本轮**不带入评分**，避免拿记忆充证据。

### 本环境无法验证的两项（重要）

两项均为**环境限制，不构成对 my-mate 代码质量的判断**：

1. **control-plane 218 个测试文件全数失败** — 原因是 `@esbuild/win32-x64` 装在 Windows 宿主，而桥接环境是 Linux VM：
   > `You installed esbuild for another platform... "@esbuild/win32-x64" is present but this platform needs "@esbuild/linux-x64"`
2. **TypeScript 类型检查结果无效** — `services/control-plane/node_modules/@my-mate/shared-types` 为悬空 symlink（`ls` 报 `Input/output error`）。

**因此：my-mate 后端 222 个测试文件、全量 typecheck，本轮一次都没被验证过。** 评审 agent 若能在 Windows 宿主上执行 `npm run check && npm test`，其结果应**覆盖**本文多处判分（见 §7-F）。

---

## §2 事实基线

### 2.1 版本控制状态

```
git log -1 --format='%ci %h %s'
→ 2026-08-15 17:15:35 +0800  363a6c6  feat(control-plane): unlock memory fueling path...

git status --porcelain --untracked-files=all | wc -l
→ 877
```

HEAD 停在 5 周前；877 个文件未提交。历史读数：809（09-15 前后）→ 817（09-18）→ 877（09-21）。**单调上升。**

### 2.2 单体体量与门禁

| 文件 | baseline | 当前 | delta | 允许 |
|---|--:|--:|--:|--:|
| `services/control-plane/src/app.ts` | 1,118,766 | 1,113,846 | **−4,920** | +0 |
| `apps/studio/src/app.js` | 1,392,117 | 1,391,821 | **−296** | +0 |
| `apps/studio/src/styles.css` | 412,987 | 412,987 | 0 | +0 |

行数：`app.ts` 25,707；`apps/studio/src/app.js` 27,413。

```
node scripts/check-quality-gate.mjs
→ Quality gate passed (staged, unstaged, and untracked source additions).
```

门禁定义在 `scripts/check-quality-gate.mjs:15`（monolithFiles）、`:109`（checkMonolithBudget），baseline 在 `scripts/quality-gate-baseline.json`，三个文件 `allowedGrowthBytes: 0`。

**这是六轮评审以来 `app.ts` 首次负增长**，但幅度为 −0.4%。

### 2.3 09-18 之后新增的模块

control-plane（约 1,979 行）：

| 文件 | 行 | 测试 |
|---|--:|---|
| `orchestration-protocol.ts` | 1,356 | `test/orchestration-protocol-reviewer-coverage.test.ts` |
| `conversation-intent-router.ts` | 267 | `test/conversation-intent-router.test.ts` |
| `conversation-file-generation.ts` | 187 | **无** |
| `agent-task-file-contract.ts` | 78 | `test/agent-task-file-contract.test.ts` |
| `conversation-artifact-review.ts` | 47 | **无** |
| `conversation-orchestration-claim.ts` | 44 | `test/conversation-orchestration-claim.test.ts` |

studio（约 2,230 行）：`task-workspace-model.js` 1,330、`task-guidance-model.js` 622、`workboard-files-model.js` 129、`workspace-change-diff-model.js` 105、`workspace-file-preview-controller.js` 33、`task-files-view.js` 11、`styles/workspace-review.css` 92。

主题集中于**会话内文件生成 / 预览 / diff / 下载**。`docs/` 无对应设计记录。

可跑的测试：`npm run test:tooling` **25/25 通过**；`npm --prefix apps/studio test` **498/498 通过**。

### 2.4 131 遗留的四条命题，本轮状态

| # | 命题 | 状态 | 锚点 |
|---|---|:--:|---|
| Q1 | 执行边界收敛 | **未做** | `config.ts:311` 仍二值 `"control-plane-in-process" \| "runtime-worker"`；`:324` 默认返回前者 |
| Q2 | egress 真强制 | **见 §2.6** | `egress-policy.ts` mtime `Sep 18 07:56`（早于上轮评审），3,756 字节 |
| Q3 | 存储双写退出 | **仍 1 域** | `relational-cutover.ts:713` 抛 `relational_only is currently implemented only for the conversation domain.` |
| Q4 | 分类法收敛 | **未做** | `types.ts:4575` 4 值；`:4607` 3 值；`execution-effectiveness.ts` 仍在；`@deprecated` 仍 5 处 |

### 2.5 能力清单对照（模块计数）

`services/control-plane/src` 下按关键词计数：

| 能力 | My Mate | DSH（包） |
|---|--:|---|
| memory | **28** | **无 memory 包** |
| skill | 6 | `skill/` |
| mcp | 4 | `mcp/` |
| schedule | 3 | `schedule/` |
| checkpoint | 2 | — |
| context | 2 | `context/` |
| subagent | 1 | `subagent/` |
| **compaction** | **0** | **`compaction/` 能力族** |
| **hooks** | **0** | `hooks/` |
| **lsp** | **0** | `lsp/` |
| **terminal / shell** | **0 / 0** | `terminal/` `shell/` |
| credentials | 0 | `credentials/` |
| 超大输出治理 | **无** | **`spill/` 能力族** |

my-mate 的 28 个 memory 模块包含：`memory-encryption`、`memory-embedding-provider`、`memory-tier-store`、`memory-sharing-store`、`memory-auto-recall`、`memory-lifecycle`、`memory-intelligence`、`memory-retrieval-index` 等。

DSH `compaction/` README 自述：
> "a Service Definition, a summarizing provider, a model-free tool-result pruning companion, and a human command Consumer."

DSH `spill/` README 自述：
> "persists oversized tool output and replaces the inline result with a bounded preview and retrieval locator."

### 2.6 隔离层：本轮最关键的取证（含对 133 的更正）

**进程级约束**

全仓扫描 `services/*/src` + `apps/desktop/electron`：

```
grep -rioh "seatbelt|sandbox-exec|bubblewrap|bwrap|landlock|AppContainer|seccomp|iptables|nftables"
→ 0 处
```

DSH `packages/sandbox/` 同类关键词计数：`bwrap` 136、`Landlock` 88、`Seatbelt` 74、`Bubblewrap` 5、`Job object` 7、`AppContainer` 4。三平台真实实装。

DSH 并把约束贯到文件层，`fs-sandbox/` README：
> "extends `fs-local` and fences write/edit by the per-call mode + workspace root policy (read-only denies, workspace-write contains to the session workspace + temp roots), reads pass through"

**网络层 —— 这里更正 133 的说法**

> **133 §3 写"my-mate 在这一层没有任何东西"，对网络侧判断过重，此处更正。**

`services/control-plane/src/runtime-worker-network-policy.ts`（156 行）定义了完整策略模型：

```ts
:8  mode:        "none" | "unrestricted" | "allowlist" | "firewall_allowlist" | "proxy_allowlist"
:9  enforcement: "network_none" | "application_guard_only" | "network_namespace_firewall"
                 | "authenticated_proxy" | "operator_acknowledged"
```

`:26-30` 对 `proxy_allowlist` **拒绝启动**，理由写得诚实：
> `"Runtime Worker proxy_allowlist requires an externally enforced proxy network; this provisioner cannot claim that boundary."`

`runtime-worker-firewall-keeper.ts`（78 行）预解析 allowlist 到 IP，注释：
> "Resolves every destination before the namespace exists, so it never needs DNS access."

`services/control-plane/scripts/runtime-worker-firewall-provisioner-smoke.ts:167-168` 真去 `docker inspect` 验证：
```
NetworkMode === `container:${keeperName}`  否则抛 "Worker did not join keeper namespace"
```

即：**keeper 边车持有 network namespace，worker 容器加入它**。这是业界标准做法（与 Claude Code devcontainer 防火墙同形）。

**但缺口明确**：

```
grep -rn "network_namespace_firewall" services/ scripts/ --include='*.ts' --include='*.mjs'
→ 0 处（除 runtime-worker-network-policy.ts:9 自身声明外，无任何引用）

全仓 iptables|nftables|ipset → 0 处
```

**结论：策略模型完整、namespace 接线为真、但 namespace 内没有任何包过滤实现。** `network=none` 是真控制；`firewall_allowlist` 是**声明但未接线的枚举值**。

`egress-policy.ts:39` 自述：
> "Docker networking remains an operator-level control; this guard is not a claim that arbitrary child-process traffic can be filtered by Node."

### 2.7 Codex 事实（官方文档，2026-09 核对）

- `sandbox_mode`：`read-only` / `workspace-write` / `danger-full-access`
- `approval_policy`：`on-request` / `never`（`untrusted` 已退役，官方给迁移指引）
- 命名权限档：`[permissions.<name>]` + `default_permissions`，内置 `:read-only` / `:workspace` / `:danger-full-access`
- Windows 专有 `[windows]` 表：`elevated` / `unelevated`
- 文件修改经 **Apply Patch** 工具
- 文档导航含：MCP servers、hooks、skills、subagents、web search（cached/live/indexed）、memory（标注 experimental）
- 文档导航**未见**：compaction / 上下文管理、LSP、显式 session resume

---

## §3 评分尺子

**8 维加权 100 分。每维 0–5，锚点如下：**

| 分 | 含义 |
|:--:|---|
| 0 | 无 |
| 1 | 仅声明 / 枚举 / 文档，无实现 |
| 2 | 单点实现，有明显缺口 |
| 3 | 覆盖主路径，可用 |
| 4 | 完备，含策略层与降级路径 |
| 5 | 可替换、可审计、多后端 |

| 维度 | 权重 | 理由 |
|---|--:|---|
| 隔离与权限 | 20 | 决定能否跑不受信任代码，是 go-live 的二值门 |
| 上下文工程 | 15 | 长任务 harness 的主要故障源 |
| 执行与编排 | 15 | 核心职能 |
| 工具与扩展面 | 12 | 决定生态天花板 |
| 持久化与恢复 | 12 | 长任务可靠性基础 |
| 工程健康度 | 10 | 决定演进速度与风险 |
| 记忆 | 8 | 差异化能力，非通用必需 |
| 产物交付 | 8 | 用户可感知价值，非架构关键 |

> 权重可争议。评审 agent 若认为"记忆"应占 15、"产物交付"应占 3，请直接改表重算——§4 给了原始分，重算成本为零。

---

## §4 评分与差距

| 维度 | 权重 | Codex | DSH | **My Mate** | My Mate 判分依据 |
|---|--:|--:|--:|--:|---|
| 隔离与权限 | 20 | 5 | 5 | **2** | 进程约束 0 处；网络有策略模型+namespace 接线（真）但无包过滤；`proxy_allowlist` 诚实 fail-closed |
| 上下文工程 | 15 | 3 | 5 | **1** | compaction 模块 0；无 spill 等价物；仅 `context-engine.ts` + `context-world-state.ts` |
| 执行与编排 | 15 | 2 | 4 | **4** | AgentDag + lease/fencing + WAL + `orchestration-protocol.ts` 1,356 行 + 审计哈希链；扣分项为两套调度器未收敛 |
| 工具与扩展面 | 12 | 4 | 5 | **3** | mcp 4 + skill 6 + plugin host；hooks/lsp/terminal/shell 均 0 |
| 持久化与恢复 | 12 | 2 | 4 | **3.5** | lease store / turn lease / task checkpoint / audit store / startup-recovery-policy 齐备；SQLite 迁移仅 1 域完成 |
| 工程健康度 | 10 | 4 | 5 | **2.5** | 门禁+222 测试文件为正；7.5 万行挤 3 文件、877 未提交、HEAD 停 5 周、无许可证为负 |
| 记忆 | 8 | 2 | **0** | **5** | 28 模块含加密/embedding/分层/共享/自动召回；DSH 无此包，Codex 标 experimental |
| 产物交付 | 8 | 1 | 3 | **5** | 生成→预览→diff→下载闭环；Codex 终端、DSH 客户端自理 |
| **加权总分** | 100 | **62.2** | **83.4** | **59.6** | |

### 差距分布（对 DSH）

| 维度 | 差值 |
|---|--:|
| 隔离与权限 | **−12.0** |
| 上下文工程 | **−12.0** |
| 工程健康度 | −5.0 |
| 工具与扩展面 | −4.8 |
| 持久化与恢复 | −1.2 |
| 执行与编排 | 0 |
| 产物交付 | +3.2 |
| 记忆 | **+8.0** |
| **净差** | **−23.8** |

**两个维度吃掉 24 分，等于全部净差距。其余六项合计 +1.4。**

补齐隔离（+12）与上下文（+12）后总分 83.6，与 DSH 同档。两者都有成熟参考实现，不需要产品决策。

---

## §5 本轮评审中我的自我更正记录

列出以便评审 agent 判断我的可靠性：

| # | 我曾主张 | 实际 | 如何发现 |
|---|---|---|---|
| 1 | `app.ts:10882` 把进程内调用标成 Worker 执行，违反 docs/126 | 错。`app.ts:10148` 按 `session.metadata.execution_boundary` 分支并真实调用 dispatcher，不可用时 fail closed | 深读调用链后自行撤回 |
| 2 | `tsc --noEmit` 364 错误是 go-live 阻塞 | 错。悬空 symlink 导致 56 个 TS2307 级联出 ~308 个 TS2339，结果无效 | 查 node_modules 链接状态 |
| 3 | （133 §3）my-mate 网络隔离层什么都没有 | 过重。存在五档策略模型 + keeper namespace 接线 + fail-closed 设计；缺的是包过滤 | 本轮扫到 `runtime-worker-firewall-keeper.ts` 后复查 |
| 4 | （上一轮口头）评分表已写入 `docs/134` | 未写。本文件才是那份 | 落盘前核对 `ls docs/13*.md` |

---

## §6 复验命令清单

评审 agent 可直接执行以下命令挑战本文结论。**Windows 宿主执行，非容器。**

```powershell
# §2.1 版本控制
git -C C:\project\my-mate log -1 --format='%ci %h %s'
git -C C:\project\my-mate status --porcelain --untracked-files=all | Measure-Object -Line

# §2.2 门禁与体量
node scripts/check-quality-gate.mjs
(Get-Item services\control-plane\src\app.ts).Length

# §2.4 四条命题
Select-String -Path services\control-plane\src\config.ts -Pattern "AgentDagExecutionBoundary|control-plane-in-process"
Select-String -Path services\control-plane\src\types.ts -Pattern "OrchestrationDecisionMode =|ExecutionShape ="
Select-String -Path services\control-plane\src\relational-cutover.ts -Pattern "relational_only is currently"

# §2.6 隔离层（最关键，本文判分 2 的依据）
Get-ChildItem services,apps\desktop\electron -Recurse -Include *.ts,*.cjs |
  Select-String -Pattern "seatbelt|bwrap|landlock|AppContainer|seccomp|iptables|nftables"
Get-ChildItem services,scripts -Recurse -Include *.ts,*.mjs |
  Select-String -Pattern "network_namespace_firewall"

# §1 最重要：本轮未验证的部分
npm run check
npm test
```

**若 `npm run check && npm test` 大面积失败，本文「工程健康度 2.5」偏高，且 §2.3「新模块带测试」的结论需要下调。**

---

## §7 我自认最可能被推翻的判分

按被推翻概率排序。评审 agent 应优先攻击这几条。

**A. 上下文工程 = 1 分（权重 15，影响最大）**
依据是**模块级缺失**（compaction 目录 0 个文件）。但 `app.ts` 有 25,707 行，我**没有逐行读完**——压缩/截断逻辑完全可能内嵌其中。若确有实现，此项应升至 2–3，总分 +3~6。**这是最脆弱的一分。**

**B. Codex 上下文工程 = 3 分**
依据是官方文档导航未列 compaction。但**文档缺失 ≠ 能力缺失**，Codex 实际有上下文管理。此分可能偏低，会**缩小** my-mate 与 Codex 的差距（当前仅 2.6 分，本就在噪声内）。

**C. 隔离与权限 = 2 分**
我给 2 而非 1，是因为 `network=none` 与 keeper namespace 接线为真、fail-closed 为真设计。若评审认为"声明了 `firewall_allowlist` 却不实现"本身构成误导性承诺，可判 1，总分 −4。反之若发现容器编排层（compose / k8s manifest / Dockerfile）另有网络规则，应判 3。**我只扫了 `.ts/.mjs/.cjs`，未扫 YAML 与 Dockerfile。**

**D. docs/130 四条 P0 UI 问题判"未改"**
依据是 studio 改动文件清单与四条主题**零交集**，属静态检索，**非运行时验证**。若 GPT 用了我未预料的命名，此判定偏严。应启动应用截图复核。

**E. 工程健康度 = 2.5 含"无许可证"扣分**
若 my-mate 定位为纯内部项目，许可证不应计分，此项应升至 3，总分 +1。

**F. 全部 my-mate 后端判分**
建立在 222 个测试文件**从未被验证**的前提上（见 §1）。Windows 宿主的 `npm run check && npm test` 结果应覆盖 §4 中至少「执行与编排」「持久化与恢复」「工程健康度」三项。

**G. Hermes 缺席**
四方对比实际只做了三方。若 Hermes 在隔离或上下文维度强于 DSH，"主流水位"应上移，my-mate 差距扩大。

---

## §8 需要评审 agent 回答的问题

1. §7-A：`app.ts` 内是否存在上下文压缩/截断实现？若有，上下文工程应判几分？
2. §7-C：容器编排配置（compose/k8s/Dockerfile）中是否存在网络规则？隔离应判几分？
3. §3 的权重分配是否合理？若不合理，按你的权重重算总分是多少？
4. 「两个维度吃掉全部净差距」这个结论，在你的权重下是否依然成立？
5. 补隔离与上下文两项即可同档 DSH —— 这个判断是否过于乐观？是否存在我未识别的第三处塌陷？
