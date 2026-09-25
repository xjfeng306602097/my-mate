# 四方 Harness 对比复核（Codex / Hermes / DeepSeek Harness / My Mate）

日期：2026-09-21
上一版：[docs/131](./131-harness-completeness-review-2026-09-18.md)（2026-09-18）
配套：[docs/132](./132-implementation-review-2026-09-21.md)（本轮实现现状）

**取证口径**
- DeepSeek Harness：本地源码实测（`C:\project\deepseek-harness`），带包名/路径
- Codex：官方文档实查（`learn.chatgpt.com/docs/config-file/*`，`developers.openai.com/codex/local-config` 已 302 迁移到此）
- My Mate：本地源码实测
- **Hermes：本轮未复测**——上一轮用的本地解压源码已不在盘上，131 的数字原样带过并标注，不作为本轮结论依据

---

## 0. 结论先行

这三天 my-mate 新增的"会话内文件工作区"**确实动了对比位置**，但动的是一条它本来就不落后的维度。

**真正拉开差距的那条，反而被这次对比测出来比 131 说的更严重：**

| | 进程级隔离实现 |
|---|---|
| **Codex** | `sandbox_mode` 三档（read-only / workspace-write / danger-full-access）+ 命名权限档 `[permissions.<name>]` + Windows `elevated/unelevated` |
| **DeepSeek Harness** | `sandbox-local` 实装 **Seatbelt(74) / Bwrap(136) / Landlock(88) / AppContainer(4) / Job object(7)** |
| **Hermes** | 未复测 |
| **My Mate** | **全仓 0 处**（见 §3 证据） |

131 里我把 Q2 写成"egress 未做"。这次全仓扫下来，问题比那更大：**my-mate 在进程受限这一层上没有任何 OS 级原语**，不只是出网没拦住。

---

## 1. 三天的改动改变了什么

132 记录的新增：control-plane 6 个新模块（约 1,979 行）+ studio 6 个新模块（约 2,230 行），主题是**会话里生成文件、预览、看 diff、下载产物**。

对照 DSH 的同类能力：

| 能力 | DSH | My Mate（含本轮新增） |
|---|---|---|
| 产物落地 | `attachment/` + `attachment-local/`（内容寻址存储，`DSH_HOME` 下私有） | `workspace-change-set`、`artifact-worker-runner`、`conversation-file-generation`（新） |
| 超大工具输出 | **`spill/` 家族**：持久化超长输出，行内替换为有界预览 + 检索定位符（`spill` / `spill-local` / `spill-policy`） | ❌ 无对应物 |
| 文件工具契约 | `fs/` 服务定义：受界文本 IO、原子变更、**版本守卫**、read-before-edit 策略门 | `agent-task-file-contract`（新，78 行） |
| 用户侧预览/diff | 由客户端承担 | `workspace-change-diff-model`、`workspace-file-preview-controller`、`task-files-view`（均新） |

**读法**：my-mate 这三天补的是**用户可见的那一半**（预览、diff、下载入口），DSH 强的是**协议/存储的那一半**（内容寻址、版本守卫、read-before-edit、溢出治理）。两边不是同一段。

- my-mate 在**会话内产物交付体验**上，现在确实比 Codex（纯终端）和 DSH（客户端自理）更完整——这是本轮唯一一条"领先"。
- 但 `spill/` 那条是硬缺口：**工具输出撑爆上下文**是所有 harness 的共性故障点，DSH 用一个独立能力族治理它，my-mate 没有对应设计。

---

## 2. Codex 事实刷新（131 已过时）

131 记的是 `sandbox_mode` 三档 + `approval_policy` 两档。当前官方文档（`learn.chatgpt.com/docs/config-file/config-basic`）已扩到：

- `sandbox_mode`：`read-only` / `workspace-write` / `danger-full-access`
- `approval_policy`：`on-request` / `never`（**`untrusted` 已退役，官方给了迁移指引**）
- **新增**：命名权限档 `[permissions.<name>]` + `default_permissions`，内置 `:read-only` / `:workspace` / `:danger-full-access`
- **新增**：Windows 专有 `[windows]` 表，`elevated` / `unelevated`
- 文件修改走 **Apply Patch** 工具

**含义**：Codex 把"权限"从单一模式升级成**可命名、可复用、可按场景切换的档位**。my-mate 的执行边界仍是 `config.ts:311` 的二值枚举（`control-plane-in-process` / `runtime-worker`），且默认恒为前者——差距在这三天里是**被动扩大**的。

---

## 3. 隔离层证据（本轮新测，最重要的一条）

**DSH**，`packages/sandbox/`：

```
sandbox/          服务定义 + 逃逸词汇表            ctx.sandbox
sandbox-local/    本地平台约束后端                registers on ctx.sandbox
sandbox-policy/   按会话的持久沙箱策略            ctx.sandboxPolicy
```

`packages/sandbox` 全目录关键词计数：`Landlock` 88、`bwrap` 136、`Seatbelt` 74、`Bubblewrap` 5、`AppContainer` 4、`Job object` 7。**三平台真实装了**。

并且 DSH 把这套**贯到了文件层**——`fs-sandbox/`：

> "extends `fs-local` and fences write/edit by the per-call mode + workspace root policy (read-only denies, workspace-write contains to the session workspace + temp roots), reads pass through"

这就是 Codex 的模型，做成了可替换 capability；同族还有 `fs-e2b/`（远端运行时）。

**My Mate**，全仓扫描 `services/*/src` + `apps/desktop/electron`：

```
seatbelt|sandbox-exec|bubblewrap|bwrap|landlock|AppContainer|seccomp|iptables|nftables
→ 0 处
```

`services/runtime-worker/src` 全部 15 个文件里，与隔离相关的只有 `egress-policy.ts`（3,756 字节，替换 `globalThis.fetch`），以及 `scoped-workspace.ts` / `workspace-context.ts`（路径作用域，非 OS 强制）。

**判定**：my-mate 的隔离实际只有一层——**Docker 容器边界**。容器之内，agent 起的子进程可以任意读写容器文件系统、任意出网；`egress-policy.ts` 自己在 `:39` 承认了这点。

这不是"还没做的优化项"，这是**产品对外承诺与实现之间的缺口**。

---

## 4. 刷新后的四方矩阵

| 维度 | Codex CLI | Hermes*(未复测)* | DeepSeek Harness | **My Mate** |
|---|---|---|---|---|
| 定位 | 终端编码 agent | 自改进个人 agent 平台 | 通用 agent harness | Agent 执行控制面 |
| 架构 | 单体 CLI | Python 单体 + 多网关 | **49 包 Cordis 插件体系** | 3 服务 + 4 客户端，**核心三文件 7.5 万行** |
| **进程隔离** | ✅ 三档 + 命名权限档 | — | ✅ **Seatbelt/Bwrap/Landlock/AppContainer** | ❌ **0 处 OS 级原语** |
| **文件写入围栏** | ✅ workspace-write 限定 | — | ✅ `fs-sandbox` 按调用模式围栏 | ⚠️ 路径作用域，非强制 |
| **出网控制** | OS 沙箱内建 | — | 沙箱层覆盖 | ❌ 仅 Node `fetch` 覆写，自述拦不住子进程 |
| 文件工具契约 | Apply Patch | — | ✅ 版本守卫 + read-before-edit | ⚠️ `agent-task-file-contract` 78 行，新 |
| 超大输出治理 | — | — | ✅ **`spill/` 能力族** | ❌ 无 |
| **会话内产物交付** | ❌ 终端 | — | ⚠️ 客户端自理 | ✅ **预览/diff/下载（本轮新增，领先）** |
| 多 agent 编排 | — | — | `subagent/` `workflow/` `plan/` `goal/` | ✅ AgentDag + `orchestration-protocol`（1,356 行，本轮提取） |
| 持久化 | 本地文件 | — | `storage/` + `session-query/` | ⚠️ SQLite 迁移仅 conversation 一域完成 |
| 可观测性 | — | — | `runtime-diagnostics/` | ✅ Prometheus `/metrics`（09-18 完成） |
| 单体门禁 | — | — | 包边界天然约束 | ✅ `allowedGrowthBytes: 0`，本轮首次负增长 |
| 许可 | OpenAI 官方 | MIT | 开源 | 无 |

\* Hermes 行取自 131 记录，本轮源码不在盘上，未复测，不作结论依据。

---

## 5. My Mate 的优势 / 劣势（按本轮证据重列）

### 优势（真实且可验证）

1. **会话内产物交付是四家里最完整的。** 生成→预览→diff→下载在一条链上，Codex 停在终端、DSH 交给客户端。这是本轮新增，也是 my-mate 唯一一条明确领先。
2. **编排层有真东西。** AgentDag + lease/fencing + WAL + 审计哈希链 + 本轮提取的 `orchestration-protocol`（定义/校验/编译）。DSH 的 `workflow/plan/goal/subagent` 是分散能力，my-mate 是一套闭合的 DAG 执行语义。
3. **单体门禁是四家里唯一的显式反腐化机制**，且已产生负增长。
4. **可观测性已落地**（Prometheus `/metrics` + 三处真实调用点）。

### 劣势（按严重度排序）

1. **进程隔离缺席。** 两个可比对象都实装了 OS 级约束，my-mate 是 0。只要 runtime-worker 会执行不受信任的 agent 代码，这就是 go-live 的硬阻塞，不是路线图项。
2. **无超大输出治理。** DSH 的 `spill/` 是独立能力族；my-mate 没有对应物，长任务撑爆上下文是可预期故障。
3. **单体体量仍是数量级差距。** DSH 用 49 个包承载 52 万行 TS；my-mate 约 8 万行里有 7.5 万挤在三个文件。门禁只冻住了增量。
4. **执行边界二值且默认单值**，对照 Codex 的命名权限档，差距在扩大。
5. **存储迁移只完成 1 个域**，`relational-cutover.ts:713` 仍硬抛。
6. **无许可证**，877 个文件未提交、HEAD 停在 2026-08-15。

---

## 6. 能不能上线：对照答案

**面向"跑受信任的自有代码"（内部工具 / 单人使用）**：可以。编排、产物交付、可观测性都够用，隔离缺失在这个场景下不构成风险。

**面向"跑不受信任的 agent 代码 / 多租户 / 对外产品"**：不能。§3 的 0 处扫描结果就是答案——Codex 和 DSH 都在这一层做了实装，my-mate 连原语都没引入。在补上进程约束之前，任何"沙箱隔离"的对外表述都不成立。

### 要追平隔离层，最短路径

不必自研。`fs-sandbox` 的模型（按调用模式 + workspace root 围栏，读放行）是现成的，DSH 的 `sandbox-local/profiles.ts` 就是三平台 profile 的参考实现。按 my-mate 的形态：

1. 在 `runtime-worker` 引入平台后端：Linux 用 Landlock + bwrap，Windows 用 AppContainer + Job object
2. 把 `scoped-workspace.ts` 的路径作用域从"约定"升级为"内核强制"
3. 出网从 Node 层挪到容器网络策略层（iptables/nftables 或 sidecar 代理），`egress-policy.ts` 降级为快速失败提示而非安全边界

三步做完，§4 矩阵里 my-mate 那三个 ❌ 一起变 ✅，其余维度本来就不落后。
