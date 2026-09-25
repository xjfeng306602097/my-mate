# 修复验收 + Harness 完备度对比（Codex / Hermes / DeepSeek Harness）

日期：2026-09-18
基线：`C:\project\my-mate` 工作区当前状态（仍未提交）
对比方法：**DeepSeek Harness 与 Hermes 用本地源码实测**，Codex 用官方文档实查。不凭记忆。

---

## 第一部分：GPT 修复验收

对照 [docs/129](./129-current-state-handoff-2026-09-18.md) §6 的六个命题逐条判定。

| # | 命题 | 判定 | 证据 |
|---|---|:--:|---|
| **Q5** | 单体拆分的强制机制 | ✅ **完成，质量高** | `scripts/check-quality-gate.mjs:15` `monolithFiles = [app.ts, app.js, styles.css]`；`scripts/quality-gate-baseline.json` 三个文件 **`allowedGrowthBytes: 0`**；`:109 checkMonolithBudget` 超限报 `move new code into a focused module`；已串进 `package.json:13 check:quality` → `npm run check` → PR 门禁 |
| **Q6** | 可观测性接入 | ✅ **完成，质量高** | `control-plane-metrics.ts`（191 行）Prometheus 文本格式（`# HELP` / `# TYPE`）+ counters/histograms；`:187` 注册 `/metrics` 路由；**真接了三处调用点**：`agent-dag-runner.ts:62`（DAG 执行/lease 冲突/恢复/重试）、`conversation-provider.ts:48`（provider 失败/重试）、`app.ts:154` |
| **Q3** | 存储双写退出 | ⚠️ **部分（1/121 域）** | `relational-cutover.ts:35` phase 枚举已含 `relational_only` / `compatibility_removed`，`:81` targetPhase 开放到 `relational_only`；有 parity 证据守卫（`:226`、`:655`、`:662` 三处 refuse）。**但 `:713` 明确抛错**：`relational_only is currently implemented only for the conversation domain` |
| **Q1** | 执行边界收敛 | ❌ **未做** | `config.ts:324` 默认仍返回 `control-plane-in-process`；两套调度器未归并 |
| **Q2** | egress 真强制 | ❌ **未做** | `runtime-worker/src/` 文件清单未变，仍只有 `egress-policy.ts` 的 `globalThis.fetch` 替换；无 iptables/代理/eBPF 任何执行层 |
| **Q4** | 分类法收敛 | ❌ **未做** | `types.ts:4575` `OrchestrationDecisionMode` 仍 4 值、`:4607` `ExecutionShape` 仍 3 值、`execution-effectiveness.ts:3` `ExecutionEffectivenessRoute` 仍在 = 仍 4 套；`@deprecated` 全文件仍只有 5 处 |

**评价**：GPT 挑了**能独立完成、边界清晰**的两条做完了，而且做得对——尤其 Q5 的 `allowedGrowthBytes: 0` 是这个项目三次评审以来第一个真正能阻止单体增长的机制。Q3 做对了机制和守卫，只落了一个域。Q1/Q2/Q4 三条**都是需要跨模块重构 + 产品决策**的，没有动，这个取舍是合理的。

### 遗留的硬事实

- `git HEAD` 仍是 **2026-08-15**，未提交文件从 809 涨到 **817**。所有工作仍无提交、无回滚点、未被 CI 验证过。
- 门禁 baseline 的含义是**冻结当前体积**而非强制缩小（文件自述 "permits existing monolith size only"）。当前 `app.ts` 1,118,766 字节 = baseline，即**从今天起只进不出被禁止，但已有的 109 万字节留在原地**。

---

## 第二部分：四方 Harness 完备度对比

### 2.1 先明确：这四个不是同一类东西

| | **Codex CLI** | **Hermes Agent** | **DeepSeek Harness** | **My Mate** |
|---|---|---|---|---|
| 定位 | 终端编码 agent | 自改进个人 agent 平台 | **通用 agent harness**（everything is a plugin） | Agent 执行控制面 |
| 架构 | 单体 CLI | Python 单体 + 多网关 | **49 个包的 Cordis 插件体系** | 3 服务 + 4 客户端单体 |
| 规模（实测） | 闭源 | Py 1,570,886 行 / TS 285,843 / TSX 175,668 | **TS 524,673 行 / TSX 66,633** | TS/JS 约 8 万行（核心三文件占 7.5 万） |
| 许可 | OpenAI 官方 | MIT | 开源（DeepSeek AI） | 无 |

**DSH 是四者中唯一和 my-mate 同属"harness 基础设施"这一层的**，因此它是最有意义的对标。

### 2.2 能力矩阵（✅有 / ⚠️部分 / ❌无）

| 能力 | Codex | Hermes | **DSH** | **My Mate** | 说明 |
|---|:--:|:--:|:--:|:--:|---|
| **OS 级进程沙箱** | ✅ | ⚠️ | ✅ | ❌ | DSH `sandbox-local/` 提供 bwrap/Landlock/Seatbelt 后端 + `sandbox-policy/` 按会话持久化策略 + fail-closed；Codex 同级。**my-mate 只有容器级 + fetch monkey-patch** |
| 容器/远程执行域 | ⚠️ | ✅ | ✅ | ✅ | Hermes 7 种 backend（含 Modal/Daytona/Vercel serverless）；DSH 有 `e2b/`；my-mate 有 Docker worker |
| 持久会话 + 恢复 | ✅ | ✅ | ✅ | ✅ | DSH `session/` JSONL+SQLite 双后端 + projection seam |
| 会话检索/血缘 | ⚠️ | ✅ | ✅ | ⚠️ | DSH `session-query/`：逻辑语料、有界读取、**lineage、事件关系、语义过滤、SQLite FTS**；Hermes 有 FTS5+LLM 摘要 |
| Subagent 委派 | ✅ | ✅ | ✅ | ✅ | DSH `subagent/` 是 provider-registry 契约 + 模型可见委派工具 |
| 后台任务 | ⚠️ | ✅ | ✅ | ✅ | DSH `jobs/` 通用后台运行时 + `job_*` 控制工具 |
| **持久 DAG 工作流** | ❌ | ❌ | ⚠️ | ✅ | **这是 my-mate 唯一真正领先的一项**。DSH `workflow/` 是 **code-as-workflow**：`workflow-worker-thread/` 在 worker thread realm 里跑工作流代码（`realm.ts`/`session.ts`/`protocol.ts`），不是带人工闸门的持久 DAG |
| 计划/评审态 | ⚠️ | ❌ | ✅ | ✅ | DSH `plan/`：Plan collaboration state，有 direct entry command 和 **reviewed exit** |
| **人工闸门** | ⚠️工具级 | ⚠️工具级 | ⚠️工具级 | ✅工作流级 | DSH `interaction/`：`user-approval`（one-shot 审批）+ `permission-presets` + `user-questions`。**三家都是"单次工具调用级、人必须在场"；my-mate 的 Gate 是节点级、可持久化、能跨重启、有独立 Reviewer 角色** |
| 独立 Reviewer 节点 | ❌ | ❌ | ❌ | ✅ | |
| **防篡改审计链** | ❌ | ❌ | ❌ | ✅ | Hermes 源码 grep `previous_hash\|audit_chain\|hash_chain` **0 命中**；DSH 49 个包无审计包。my-mate `audit-store.ts:117-136` 含防分叉校验 |
| 治理三段式 | ❌ | ❌ | ❌ | ✅ | |
| 多用户身份 | ❌ | ⚠️ | ❌ | ✅ | **DSH `identity/` 明确写的是 "Shared anonymous identity"** —— 它压根不做多用户 |
| Skills | ⚠️ | ✅ | ✅ | ⚠️ | DSH `skill/` 是 provider registry + local provider + 模型可见 catalog/loader；Hermes 有自改进闭环 |
| MCP | ✅ | ✅ | ✅ | ⚠️ | my-mate 只实现 tools 一个 primitive |
| **插件/扩展体系** | ⚠️ | ⚠️ | ✅ | ❌ | **DSH 是四者中最强的**：Cordis Service Definition / Provider / Consumer 三角色分离，`ctx.effect()/on()/waterfall()`；`extensions/` 甚至支持**模型自己写插件并挂载**；`bundle/` 是可安装的 profile 补丁层。my-mate 5 个内建插件、无 install 端点 |
| 与其他 harness 互操作 | — | ⚠️ | ✅ | ❌ | DSH `hooks/` 直接内置 **Claude Code / Codex 的 wire-protocol 库**；`acp/` + `sdk/`（JSON-RPC 跨进程） |
| 调度 | ❌ | ✅ | ✅ | ✅ | |
| 可观测性导出 | ⚠️ | ⚠️ | ✅ | ✅**新** | DSH `runtime-diagnostics/`；my-mate 今天刚加 `/metrics` |
| 上下文压缩 | ✅ | ✅ | ✅ | ⚠️ | DSH `compaction/` 是独立 capability family；另有 `spill/` 处理超大工具结果 |
| 桌面 GUI | ❌ | ⚠️ | ✅ | ✅ | DSH `host/` + `client/` 是完整 Web GUI |
| 分发 | ✅ | ✅ | ✅ `npx` | ❌ | |

### 2.3 工程组织对比（这一项差距最大）

| | DSH | My Mate |
|---|---|---|
| 模块化 | **49 个包**，每包有 README + tests + `invariant.ts` | 3 个服务，核心逻辑集中在 3 个超大文件（合计 75,623 行） |
| 依赖治理 | 模块依赖图**自动生成且 CI 新鲜度门禁**（`pnpm run gen-module-graph`） | 无 |
| 文档门禁 | 脚本强制每包 README 含 "Model Experience" 与 **"Known Limitations and Deferred Work"** 章节，带 allowlist | 无 |
| Lint/质量 | oxlint（11KB 配置）+ knip（死代码）+ jscpd（重复代码）+ lefthook（pre-commit） | 今天刚加 `check-quality-gate.mjs` |
| 测试 | **7 个 vitest 配置**（unit/e2e/snapshot/web/web-stress/web-perf/shared） | node:test + 209 个文件，单一配置 |
| CI | GitHub + GitLab 双 CI | GitHub 单 job，仅 ubuntu |
| 架构决策记录 | `.agents/notes/implemented/` 按 feature/architecture 分类留痕 | docs/ 编号文档，但看板 Done 曾多次自报失真 |

**DSH 那套"每个包必须写明自己的已知限制和未竟工作、依赖图自动生成并在 CI 里卡新鲜度"的做法，正是 my-mate 三次评审都在栽跟头的地方。** 这是可以直接抄的。

---

## 第三部分：结论

### 3.1 "是否足够完备" —— 作为通用 harness：不完备

把 my-mate 当 harness 和 DSH/Codex/Hermes 比，它在**harness 的本职能力上全面落后**：

1. **没有 OS 级沙箱**。Codex 和 DSH 都有 Seatbelt/Landlock/bwrap；my-mate 只有容器 + 一个自己承认"拦不住子进程"的 fetch 守卫。对一个要跑第三方 provider CLI 的 harness，这是本职能力的缺失。
2. **没有真正的插件体系**。DSH 的 Service Definition/Provider/Consumer 三角色分离 + 模型可自写插件，是 my-mate `plugin-host.ts` 完全不具备的层次。my-mate 的 `permission_scopes` 至今是纯装饰（无执行检查点）。
3. **没有分发**。DSH `npx @deepseek-ai/dsh web` 一行启动；Hermes 一行安装脚本；my-mate 没有安装路径。
4. **上下文工程缺位**。DSH 的 `compaction/` + `spill/` + `session-query/` 是三个独立成熟的 capability family，my-mate 只有一个 `context-engine.ts`（8.4 KB）。
5. **模块化差一个数量级**。49 个独立包 vs 3 个超大文件。

### 3.2 但它在另一条线上是四者中唯一的

| 能力 | 谁有 |
|---|---|
| 持久 DAG 工作流（跨重启、可恢复、节点级重试） | **只有 my-mate** |
| 工作流级人工闸门（持久化、人不在场也成立） | **只有 my-mate** |
| 独立 Reviewer 节点 | **只有 my-mate** |
| 防篡改审计哈希链 | **只有 my-mate** |
| 治理提案-评审-应用三段式 | **只有 my-mate** |
| 真多用户身份与 RBAC | **只有 my-mate**（DSH 明确是 anonymous identity） |

**这六条不是巧合，它们是同一件事的六个面：让 agent 的执行对第三方可交代。** 三个对手都在优化"单个开发者用起来多顺手"，没有一个在做"这次执行能不能拿去过审计"。

### 3.3 所以真正的判断

**不要试图在 harness 本职能力上追平 DSH/Codex——追不上，也不该追。** DeepSeek 用 49 个包、52 万行 TS 做这件事；Codex 背后是 OpenAI。my-mate 是单人项目。

**正确的姿势是：把 harness 层外包，把控制面层做深。**

- 沙箱：不要自己写，直接用 Codex 的 `workspace-write` 模式或把 DSH 的 `sandbox-local` 思路（bwrap/Landlock/Seatbelt）接进来
- 插件体系：不要自造，MCP 已经是事实标准，把 MCP 的 resources/prompts/sampling 补齐比做自己的 plugin host 划算得多
- 上下文压缩/检索：可以直接参考 DSH 的 `compaction`/`spill`/`session-query` 分层
- **把资源集中到那六条只有你有的能力上**，并且把它们做到"能拿去过审计"的程度

### 3.4 当前最该做的三件事

1. **提交代码**（817 个文件、HEAD 停在 8-15）。这已经是第二次评审提这条了，它阻塞了其他所有事。
2. **本机跑 `npm run check && npm test`**。新加的门禁能不能过，这是唯一算数的证据。
3. **补 Q2（egress 真强制）**。这是 §3.2 那六条"可交代"能力的地基——一个号称可审计的系统，出网不受控是硬伤。可以直接抄 DSH 的 `sandbox-local` 或改用容器侧 iptables，不必自己在 Node 里想办法。

---

## 边界

- DSH 分析基于 `C:\project\deepseek-harness` 本地快照（包 README + 目录结构 + 包清单），**未逐包读实现代码**；能力判定以各包 README 的自述为准。
- Hermes 基于 `.tmp-hermes-main.zip`（2026-08-12 快照）的源码 grep。
- Codex 基于 2026-09-18 官方文档实查。
- my-mate 的 `npm run check` / `npm test` **本轮仍未验证**（验证环境 workspace 符号链接跨 Windows/Linux 挂载失效）。
- 三家对手的"❌"表示在本次可见证据中未发现，不等于绝对不存在。
