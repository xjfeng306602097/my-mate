# 实现现状复核（第 6 轮）

日期：2026-09-21
基线：[docs/131](./131-harness-completeness-review-2026-09-18.md)（2026-09-18）
范围：09-18 之后三天的全部改动
方法：全部结论带 `文件:行号` 或命令输出；跑不动的检查明确标注为"本环境不可验证"，不猜。

---

## 0. 一句话结论

**质量门禁开始生效了——单体首次缩小；但 131 里挂的三条硬账（Q1/Q2/Q4）一条没动，docs/130 的四个 P0 UI 问题也没动。这三天的工作量全部投在一个新功能域上：会话内的文件/产物工作区。**

这是一次**功能推进**，不是一次**债务收口**。

---

## 1. 这三天改了什么

09-18 23:59 之后被修改的源文件（排除 node_modules）：

**control-plane（13 个）**

| 文件 | 行数 | 性质 |
|---|--:|---|
| `orchestration-protocol.ts` | 1,356 | **新**，DAG 定义/规范化/校验/编译 |
| `conversation-intent-router.ts` | 267 | **新** |
| `conversation-file-generation.ts` | 187 | **新** |
| `agent-task-file-contract.ts` | 78 | **新** |
| `conversation-artifact-review.ts` | 47 | **新** |
| `conversation-orchestration-claim.ts` | 44 | **新** |
| `app.ts` / `agent-dag-runner.ts` / `conversation-provider.ts` / `session-store.ts` / `agent-orchestration-store.ts` / `conversation-tools.ts` / `runtime-worker-conversation-turn.ts` | — | 改 |

**studio（9 个）**：`task-workspace-model.js`(1,330)、`task-guidance-model.js`(622)、`workboard-files-model.js`(129)、`workspace-change-diff-model.js`(105)、`workspace-file-preview-controller.js`(33)、`task-files-view.js`(11)、`styles/workspace-review.css`(92)、`app.js`、`styles.css`

**scripts（2 个）**：`check-quality-gate.mjs`、`check-quality-gate.test.mjs`

主题很集中：**会话里能生成文件、预览文件、看 diff、下载产物**。`task-files-view.js` 的两个函数（Files 入口按钮、workspace 快照预览按钮）就是这条线的末端。

`docs/` 无改动——这批工作没有留下设计记录。

---

## 2. 做对了的

### 2.1 单体门禁真的咬住了（首次出现负增长）

```
services/control-plane/src/app.ts   baseline 1,118,766  now 1,113,846  delta  -4,920
apps/studio/src/app.js              baseline 1,392,117  now 1,391,821  delta    -296
apps/studio/src/styles.css          baseline   412,987  now   412,987  delta      +0
```

`node scripts/check-quality-gate.mjs` → `Quality gate passed`。

这是 6 轮评审以来 **`app.ts` 第一次变小**。131 里我说 baseline 的含义是"冻结体积、不强制缩小"——现在看，冻结本身就产生了压力：新增的 1,979 行逻辑被迫落在新文件里，而不是继续往 `app.ts` 里塞。机制起作用了。

**但要看清幅度**：-4,920 字节 = **-0.4%**。`app.ts` 仍是 25,707 行，`apps/studio/src/app.js` 仍是 27,413 行。棘轮转了一格，路还是那么长。

### 2.2 新模块基本都带测试

| 模块 | 测试 |
|---|---|
| `orchestration-protocol` | `test/orchestration-protocol-reviewer-coverage.test.ts` |
| `conversation-intent-router` | `test/conversation-intent-router.test.ts` |
| `agent-task-file-contract` | `test/agent-task-file-contract.test.ts` |
| `conversation-orchestration-claim` | `test/conversation-orchestration-claim.test.ts` |
| `runtime-worker-conversation-turn` | `test/runtime-worker-conversation-turn.test.ts` |
| `desktop-runtime-guard` | `test/desktop-runtime-guard.test.ts` |
| `conversation-artifact-review` | ❌ 无 |
| `conversation-file-generation` | ❌ 无 |

studio 侧 6 个新模块中 4 个有测试（`task-files-view` 11 行、`workspace-file-preview-controller` 33 行无测试，可接受）。

**缺口**：`conversation-file-generation.ts`（187 行）没有测试，而它在"生成文件"这条主链路上。

### 2.3 legacy 执行路径被真正堵死了一道

新文件 `services/control-plane/src/desktop-runtime-guard.ts:3-6`：

```ts
const legacyRunFixture = String(environment.MY_MATE_ENABLE_LEGACY_RUN_CREATION || "").trim() === "1";
// "MY_MATE_ENABLE_LEGACY_RUN_CREATION=1 is test-only and cannot start the Desktop Control Plane."
```

之前这个开关只是分支判断（`app.ts:17066 / 17246 / 24027`），现在 Desktop 启动时直接拒绝。Path B 退役往前走了实质一步。

### 2.4 `orchestration-protocol.ts` 是一次真提取

1,356 行，导出 12 个符号，覆盖 DAG 提案升级、定义规范化/校验、从 planner draft 与 workflow template 生成定义、编译成 AgentDag。这些逻辑原本散在 `app.ts` 里。这是本轮唯一一次"把东西搬出单体"的动作。

### 2.5 可跑的测试全绿

- `npm run test:tooling` → **25/25 通过**
- `npm --prefix apps/studio test` → **498/498 通过**

---

## 3. 没动的（与 131 完全一致）

| # | 命题 | 131 判定 | 本次判定 | 证据 |
|---|---|:--:|:--:|---|
| **Q1** | 执行边界收敛 | ❌ | ❌ **无变化** | `config.ts:311` 仍 `"control-plane-in-process" \| "runtime-worker"`；`:324` 默认仍返回 `control-plane-in-process`；两套调度器并存 |
| **Q2** | egress 真强制 | ❌ | ❌ **无变化** | `runtime-worker/src/egress-policy.ts` mtime 仍是 **Sep 18 07:56**（早于上一轮评审），`:39` 自述注释原样保留："Docker networking remains an operator-level control; this guard is not a claim that arbitrary child-process traffic can be filtered by Node." |
| **Q4** | 分类法收敛 | ❌ | ❌ **无变化** | `types.ts:4575` `OrchestrationDecisionMode` 仍 4 值；`:4607` `ExecutionShape` 仍 3 值；`execution-effectiveness.ts` 仍在；`@deprecated` 仍 **5** 处 |
| **Q3** | 存储双写退出 | ⚠️ 1 域 | ⚠️ **仍 1 域** | `relational-cutover.ts:713` 仍抛 `relational_only is currently implemented only for the conversation domain.` |

### docs/130 的四个 P0 UI 问题

| # | 问题 | 状态 |
|---|---|:--:|
| 1 | 单一权威状态源，消除四处矛盾 | ❌ 未见改动 |
| 2 | 结构化 payload 不直出会话 | ❌ 未见改动 |
| 3 | 会话区拆分"对话"与"执行事件" | ❌ 未见改动 |
| 4 | 标题去 ID 化 | ❌ 未见改动 |

studio 这三天的 9 个文件全部服务于文件工作区（预览/diff/下载/change set），没有一个指向上述四条。

> 口径说明：这四条是**观感层**判断，静态代码检索无法给出和"跑起来截图"同等强度的证据。此处判定依据是——studio 改动文件清单与这四条的主题**零交集**。如果 GPT 用了我没预料到的命名做了修复，这个判定会偏严；建议启动后截图复核一次。

### git 状态持续恶化

| 时点 | 未提交文件数 |
|---|--:|
| 2026-09-15 前后 | 809 |
| 2026-09-18 | 817 |
| **2026-09-21** | **877** |

`git HEAD` 仍停在 **2026-08-15 17:15 `363a6c6`**。**五周、877 个文件的工作没有任何提交点、没有回滚位、从未被 CI 验证过。** 这一条我已经连续四轮提，它在变差不是变好。

---

## 4. 本环境验证不了的（必须在 Windows 上跑）

两条都是**环境问题，不是代码问题**，不构成对实现质量的判断：

1. **control-plane 218 个测试文件全部失败** — 原因是 `@esbuild/win32-x64` 装在 Windows 宿主上，而本会话的桥接是 Linux VM：
   > `You installed esbuild for another platform... the "@esbuild/win32-x64" package is present but this platform needs "@esbuild/linux-x64"`
2. **typecheck 不可信** — `services/control-plane/node_modules/@my-mate/shared-types` 是悬空 symlink（`Input/output error`），workspace link 在 Windows checkout 挂进 Linux 时断裂。

**唯一有效的验证是在 Windows 宿主上跑：**

```
npm run check && npm test
```

在这条跑通之前，本轮"新模块带测试"的结论只覆盖到 **studio(498) + tooling(25)**，control-plane 侧的 222 个测试文件是**未验证**状态。

---

## 5. 判断

**三天的产出质量是好的**：新模块边界清晰、大部分带测试、门禁没被绕过、`app.ts` 反而变小了。单看这批代码，是健康的工程。

**但方向是加法不是减法。** 131 列的三条硬账（执行边界、egress、分类法）有一个共同特征：**都需要跨模块重构 + 产品决策**，没法靠"再写一个新模块"解决。三天过去，新增约 3,900 行（control-plane 1,979 + studio 2,230），三条账原地不动，未提交文件从 817 涨到 877。

这不必然是错的选择——如果现在的优先级是把"会话里出文件"这条产品主线跑通，那就该先做它。但需要看清代价：

- **go-live 阻塞项没有减少。** 128 里的 B1–B4、131 里的 Q1/Q2/Q4，清单和三天前逐字相同。
- **Q2（egress）是里面唯一的安全类问题**，而且文件自己承认拦不住子进程流量。只要 runtime-worker 还会跑不受信任的 agent 代码，这条就不是"技术债"，是**未兑现的安全承诺**。
- **877 个未提交文件**意味着：这三天新写的 3,900 行，和之前五周的所有工作，共享同一个"全丢"风险面。

## 6. 如果只做三件事

1. **先提交。** 877 个文件、五周工作、零回滚点——这是当前最大的单点风险，而且修它不需要任何设计决策。按域拆几个 commit 就行。
2. **在 Windows 上跑 `npm run check && npm test`。** 本轮 control-plane 的 222 个测试文件一个都没被验证过，包括这三天新写的那 6 个模块。
3. **给 Q2 一个明确交代。** 要么实现真执行层（iptables / 代理 / eBPF），要么把 `egress-policy.ts` 的定位在文档里降级为"尽力而为的 Node 层提示"，并在产品上不宣称沙箱隔离。**现在这个状态——代码里自述拦不住、对外没说明——是最危险的一种。**

补一条给 `conversation-file-generation.ts`（187 行，主链路，无测试）加测试，成本很低。
