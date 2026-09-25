# 实现完成度 · 上线就绪度 · 与 Codex / Hermes 对比

日期：2026-09-18
基线：`C:\project\my-mate` 工作区当前状态（**未提交**）
前序：[124](./124-independent-multi-agent-review-2026-08-23.md) · [125](./125-independent-multi-agent-review-2026-08-31.md) · [126](./126-harness-reliability-p0-p2-delivery-design-2026-09-05.md) · [127](./127-runtime-optimization-delivery-2026-09-05.md)

---

## 0. 先说三个必须最先知道的事实

**① 所有工作都没提交。** `git HEAD` = `363a6c6`，日期 **2026-08-15**。之后 **0 次提交**。当前工作区：**340 个文件被修改（+46,992 / −17,823）+ 469 个未跟踪文件**。这意味着没有回滚点、没有 code review 记录、没有 CI 跑过这份代码——PR 门禁是 08-31 加的，但它从未对这 34 天的产出生效过。

**② 新的 Worker 执行边界默认是关的。** `config.ts:324` `resolveAgentDagExecutionBoundary()` 无环境变量时返回 `"control-plane-in-process"`。docs/126 的 P0-1 建了完整的 1,104 行 `RuntimeWorkerConversationTurnDispatcher`，但默认不启用——**这符合 126 自己的迁移计划**（"land types/fixtures with routing off … switch the default only after every supported harness"），不是缺陷，但要清楚：**今天跑起来的仍是旧路径**。

**③ 我无法验证它能否编译。** 见 §4.3——本次环境的 workspace 符号链接跨 Windows/Linux 挂载失效，typecheck 结果无效。**这一条必须你在本机自查。**

---

## 1. "是否已完全实现" —— 分层回答

### 1.1 docs/126 的 P0 核心：**真做了，且做对了**

我一开始误判这里是"给进程内调用贴 Worker 标签"（正是 126 明令禁止的），逐层核实后**推翻了自己的判断**。实际实现是正确的：

| 组件 | 证据 |
|---|---|
| `ConversationTurnJob` 契约 | 存在于 6 个文件：`runtime-protocol.ts`(CP)、`runtime-worker-hub.ts`、`manager-client.ts`(W)、`types.ts`(W)、`harness-contract.ts`、`runtime-protocol.ts`(shared) |
| 7 种 turn 消息 | `turn.started` / `turn.delta` / `turn.tool_call` / `turn.tool_result_needed` / `turn.checkpoint` / `turn.completed` / `turn.failed` 全部存在（另有 `turn.dispatch`） |
| 边界抽象 | `agent-turn-dispatcher.ts`（128 行）定义 `AgentTurnDispatcher` 接口 + `InProcessAgentTurnDispatcher`；并有 `assertAgentTurnDispatcherContract` / `...ExecutionBoundary` / `...DagCapabilities` 三个断言函数 |
| 真 Worker 实现 | `runtime-worker-conversation-turn.ts` **1,104 行**，`RuntimeWorkerConversationTurnDispatcher`，`executionBoundary = "runtime-worker"`，capabilities 显式声明 `desktop_capability: false` / `dependency_result_reader: false`（诚实地标出它做不到什么） |
| 路由正确 | `app.ts:10148` `if (session.metadata.execution_boundary === "runtime-worker")` → `runtimeWorkerTurnDispatcher.dispatch(guardedInput)`；**且 fail-closed**：:10149-10153 dispatcher 不可用时抛 `runtime_worker_recovery_dispatcher_unavailable`，绝不回落到进程内 |
| 边界落到会话 | `agent-dag-runner.ts:4277` 把 `execution_boundary` 写进 session metadata，:2564 有 `requiredExecutionBoundary === "runtime-worker"` 校验 |

**所以 `app.ts:10882` 那个 `dispatch: streamSessionConversationTurn` 是路由器，不是绕过。** 126 P0-1 判 **实现完成、默认关闭**。

### 1.2 125 的遗留项：多数真修了

| 125 的判定 | 现在 |
|---|---|
| `P0#11 coverage` **regressed**（代码没改 + 文档虚假声称） | ✅ **真修了**：`run-all.mjs:49` baseArgs 现含 `--experimental-test-coverage` |
| egress allowlist **零执行点** | ⚠️ **部分**：新增 `runtime-worker/src/egress-policy.ts`（87 行），`daemon.ts:3` 调用，`allowlist`/`none`/`unrestricted` 三模式，生产环境 unrestricted 需显式 `=1`。**但只拦 `globalThis.fetch`** |
| app.ts 拆分 **净倒退** | ⚠️ **方向反转了**：路由 277 → **261**，`routes/` 13 → **16** 个模块。但文件总行 25,202 → **25,835**（仍在涨） |
| 测试覆盖 | ✅ control-plane 测试 165 → **209** 个文件 |
| 内置模板为零 | 未复核（本轮未取证） |

### 1.3 UI/UX 重做：**范围是真的，但主要是"拆分 + 验收"而非"重写"**

- `apps/studio/src` 现有 **56 个 .js 文件 / 37,492 行**；其中 `app.js` 仍是 **27,465 行**（08-31 是 26,023 → **又涨了 1,442 行**），`styles.css` 22,320 行
- UI 侧改动：**53 个文件，+7,000 / −2,196**
- 新增 **20 个 e2e/验收脚本**，含 `desktop-ui-design-acceptance-e2e.mjs`、`desktop-natural-language-dag-acceptance-0917.mjs`（9-17）、`studio-browser-real-e2e.mjs`、`desktop-standalone-site-e2e.mjs`
- 新增 `apps/studio/docs/evidence/`

**判断**：验收基建建得很扎实（20 个脚本、真浏览器 e2e），但 `app.js` 单文件**继续增长**说明这不是一次"重写"，而是"在单体旁边长出模块 + 补验收"。如果你期望的"UIUX 重做完成"含义是"单体被拆掉"，那没有完成。

### 1.4 四流程 E2E 验收：PASS，但有明确边界

`docs/e2e-four-flow-acceptance-2026-09-08.md` 记录 4 条流程全 PASS（单 Agent 16 轮 / 3×16 轮并发压力 / Medium 多 Agent DAG / Kimi3+DeepSeek Flash DAG），含 3 次 WS 重连、3 次重复 lease 拒绝、1 次瞬时 Provider 故障自愈、事件序列无缺口。

**但该文档自己写明**："这轮是 deterministic acceptance，不等同于真实第三方 Provider 的网络验收。Artifact Worker 的生产镜像可用性仍需在部署环境单独验证。" —— 这句自我披露是对的，也正是上线前必须补的。

---

## 2. 能不能现在上线 —— **不能。四个硬阻塞**

| # | 阻塞项 | 为什么是阻塞 | 解法 |
|---|---|---|---|
| **B1** | **34 天工作全部未提交**（340 改 + 469 新增，HEAD 停在 8-15） | 没有回滚点；PR 门禁从未对这批代码生效；任何事故都无法二分定位 | 分批提交 + 让 `quality-gate` 真正跑一次绿 |
| **B2** | **本机 `npm run check` / `npm test` 结果未知** | 我的环境验证无效（§4.3）。在门禁没跑绿之前，"实现完成"只是声称 | 在 Windows 本机跑 `npm run check && npm test`，贴结果 |
| **B3** | **未做真实 Provider 网络验收** | 现有 4 条 e2e 全用本地 deterministic provider；真实 provider 的限流、超时、流式中断、鉴权过期都没验过 | 至少对 1 条 DAG 流程跑真实 Codex/Claude/Kimi |
| **B4** | **Artifact Worker 生产镜像可用性未验证**（文档自述） | 部署环境跑不起来就是 0 | 在目标部署环境验证镜像拉取与启动 |

**另外三条不是硬阻塞、但决定"上线给谁"**：

- **单进程单写者单数据目录**（项目自述，未变）→ 只能单机部署，不能水平扩展，不能多租户 SaaS
- **无云托管、无多人实时协作**；关键审批仍绑本机 Desktop（`desktop_attestation_required`）→ 团队场景不成立
- **egress 只拦 fetch**（§3.2）→ 不适合"跑不受信任的 agent"的场景

**结论**：以**单机 / 单用户 / 自己或小团队内部使用**为目标，把 B1–B4 解掉后可以上线。以**多租户 SaaS 或对外产品**为目标，架构上还差一次改造。

---

## 3. 与 Codex / Hermes 的对比

> 方法：Hermes 用你仓库里的 `.tmp-hermes-main.zip` **解包实测**（Python 1,570,886 行 / TS 285,843 行 / TSX 175,668 行，MIT）；Codex 用 **官方文档实查**。

### 3.1 三者根本不是同一类东西

| | **Codex CLI** | **Hermes Agent** | **My Mate** |
|---|---|---|---|
| 本质 | 终端编码 agent | 自改进个人 agent 平台 | Agent 执行控制面 |
| 核心单位 | 一次会话 | 一个持续存在的 agent | 一个持久 Workflow Run |
| 谁是用户 | 开发者本人 | 个人/极客 | 需要留痕的团队 |
| 分发 | OpenAI 官方 | MIT 开源 + 装机脚本 | 无 |

### 3.2 沙箱：**Codex 明显强于 my-mate**

Codex 用 **OS 级强制**：macOS Seatbelt、Linux/WSL2 bubblewrap（user namespace）、Windows 原生沙箱。三档模式 `read-only` / `workspace-write`（默认）/ `danger-full-access`，审批策略 `on-request` / `never`，`workspace-write` 下"上网前先问"。

my-mate 是**两层**：容器级（`--cap-drop ALL` / `--read-only` / `--user` / `--network` / `--tmpfs` / `--pids-limit`）+ 进程内 fetch 守卫。而 `egress-policy.ts` 的注释自己说清了：

> `Docker networking remains an operator-level control; this guard is not a claim that arbitrary child-process traffic can be filtered by Node.`

**即 provider CLI 和 agent 的 Bash 工具作为子进程完全绕过它。** 在"单进程内约束 agent 行为"这件事上，Codex 的 Seatbelt/bubblewrap 是 my-mate 短期内补不上的。my-mate 的优势在**容器边界 + 按风险选执行域**，那是另一个层次的隔离。

### 3.3 Hermes 实测：覆盖面碾压，治理为零

Hermes 有而 my-mate 没有（README + 源码实测）：
- **7 种 terminal backend**：local / Docker / SSH / Singularity / **Modal** / **Daytona** / **Vercel Sandbox**，后三者 serverless 持久化（闲置近零成本）
- **6 个消息平台网关**：Telegram / Discord / Slack / WhatsApp / Signal / CLI，语音转写、跨平台会话连续
- **自改进闭环**：复杂任务后自动生成 skill，skill 使用中自我改进，FTS5 会话检索 + LLM 摘要跨会话召回，Honcho 用户建模
- **内置 cron 调度**、批量轨迹生成（训练用）、ACP adapter、MIT 许可 + 一行安装

my-mate 有而 Hermes **实测没有**（在 Hermes 源码里 grep，排除 node_modules）：
- **DAG/workflow 图编排：仅 3 个文件命中** → Hermes 基本没有持久 DAG
- **审计哈希链：0 个文件命中**（`previous_hash` / `audit_chain` / `hash_chain`）→ **Hermes 完全没有防篡改审计链**
- **governance/proposal-review：仅 6 个文件** → 没有提案-评审-应用三段式

> Hermes 的 `approval` 命中很多，但集中在 `acp_adapter/edit_approval.py`、`permissions.py`——是**工具级审批**，不是**工作流级人工闸门**。

### 3.4 一句话定位

- **Codex**：单机编码最强沙箱，但不做编排、不做治理、不做长任务留痕
- **Hermes**：个人 agent 的覆盖面与自改进最强，但**没有可审计的工作流**
- **My Mate**：唯一同时有"持久 DAG + 人工闸门 + 治理三段式 + 防篡改审计链 + 证据重放"的那个——**但只在单机、且生态为零**

---

## 4. 优势与劣势

### 4.1 真实优势（有代码实证，且对标产品确实没有）

1. **防篡改审计链**——`audit-store.ts:117-136` `verifyAuditChain` 不只校验每条 hash，还校验**每个 `previous_hash` 只能被引用一次**（防分叉）+ 单根 + 单头 + 无环。**Hermes 实测 0 命中，Codex 无此概念。**
2. **治理三段式**——`governance-store.ts:88-89` 默认 `required_approvals: 1, allow_self_approval: false`；提案与评审用**不同权限**（`registry.manage` vs `governance.review`）。
3. **持久 DAG + 人工闸门 + 独立 Reviewer**——Hermes 实测仅 3 文件命中 DAG，Codex 的 subagents 是会话内委派不是持久工作流。
4. **证据诚实性**——合成证据带 `synthetic: true`，usage 不可得时显式 `availability: "unavailable"`，replay 在 legacy run 上诚实标 `partial` 而非 `pass`。**这是判断力，最难抄。**
5. **按风险选执行域**——可变项目工具强制进 Docker 并把理由持久化。Codex/Hermes 都没有这个思路。
6. **fail-closed 的工程直觉在变强**——Worker dispatcher 不可用直接抛错、生产环境 unrestricted egress 要显式 opt-in、终态守卫在写入路径强制。这轮的新代码普遍比旧代码更"敢拒绝"。

### 4.2 真实劣势

| 劣势 | 性质 | 能不能补 |
|---|---|---|
| **单进程单写者单数据目录** | 结构性 | 要重写调度与存储层 |
| **生态为零**（5 个内建插件、无 install 端点、内置模板为零） | 分发问题 | 工程补不了 |
| **沙箱弱于 Codex**（进程内 fetch 守卫 vs OS 级 Seatbelt/bubblewrap） | 工程 | 可补，但要接 OS 原语 |
| **覆盖面远弱于 Hermes**（无消息平台网关、无 serverless backend、无自改进 skill 闭环） | 产品范围 | 要大量工程 |
| **单体仍在长**（app.ts 25,835、app.js 27,465、styles.css 22,320，三者本轮全部净增长） | 技术债 | 可补，但一直在输给新增 |
| **34 天未提交** | 流程 | 今天就能补 |
| **无云托管 / 无多人协作 / 审批绑本机 Desktop** | 定位 | 取决于要不要做团队产品 |
| **自建 Studio 逆势**（Codex 寄生终端、Hermes 寄生 Telegram/Slack；my-mate 要求用户接受一个新桌面应用） | 战略 | 需要重新想分发 |

### 4.3 本次评估的边界（重要）

- **typecheck 结果无效，不构成任何结论**。`services/control-plane/node_modules/@my-mate/shared-types` 在本次 Linux VM 里是**悬空符号链接**（Windows 检出跨挂载），导致 56 个 `TS2307 Cannot find module`，其余约 308 个 `TS2339`（`Property X does not exist on type 'WorkerLeaseRecord'`）基本是它的级联。**请在 Windows 本机自行运行 `npm run check` 与 `npm test`。**
- 本轮**未跑** `npm test`、未验证 4 条 e2e 可复现、未复核内置模板/扩展生态现状。
- Hermes 对比基于 `.tmp-hermes-main.zip`（**2026-08-12** 的快照），可能落后于其当前版本。
- Codex 信息来自官方文档实查（2026-09-18）。

---

## 5. 建议的下一步（按顺序）

1. **今天**：分批提交这 34 天的工作。至少按"126 P0 实现 / UI 拆分与验收 / 测试与门禁"三组切开。
2. **今天**：本机跑 `npm run check && npm test`，把结果贴出来。这是"实现完成"唯一算数的证据。
3. **本周**：对 1 条 DAG 流程跑真实 Provider 的端到端，补上 B3。
4. **本周**：在目标部署环境验证 Artifact Worker 镜像，补上 B4。
5. **然后**：决定定位。想做单机可审计工具 → 现在的方向是对的，把 §4.1 那六条打磨成卖点；想做团队/SaaS → 先解单进程约束，其余都是后话。
6. **持续**：给 `app.ts` / `app.js` / `styles.css` 设**行数上限门禁**。这三个文件在 124、125、128 三次评审里**每次都在涨**，靠自律已经证明无效。

---

*本文的两处判断在核实中被我自己推翻并改正：① "Worker 边界是给进程内调用贴标签" → 实为正确路由且 fail-closed；② "typecheck 失败" → 环境符号链接失效，结果无效。两处都保留在正文里，以便你判断本文其余结论的可靠程度。*
