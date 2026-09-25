# My Mate 落地状态交接文档（供外部模型优化用）

日期：2026-09-18
用途：**这份文档是自包含的**。读者（GPT 或任何外部模型）没有本仓库访问权限，所有判断所需的事实都写在这里。
证据来源：`C:\project\my-mate` 工作区当前状态（未提交）+ 官方文档实查 + Hermes 源码实测

---

## 1. 这个项目是什么

**My Mate** 是一个 Desktop/Studio-first 的 **Agent 执行控制面**。不是编码 agent，不是工作流 SaaS，而是"让多个 AI agent 按可审计的方式执行长任务"的单机控制平台。

核心命题：用户在**对话**里提出任务 → 系统生成 **DAG 提案** → 用户确认 → **持久化工作流**执行（可含并行节点、独立 Reviewer、人工闸门）→ 产出 Change Set 由用户审阅应用。全程留下可重放的证据链。

**目标用户**：需要留痕、但不能把代码和数据交给云端的个人或小团队。

### 1.1 技术栈与结构

```
services/
  api-gateway/      客户端入口 BFF
  control-plane/    工作流引擎、调度、权限、持久化（TypeScript/Express 4/Node 22）
  runtime-worker/   Docker/本地 worker 守护进程 + provider harness 客户端
apps/
  studio/           PC 工作台（原生 ES module，无构建工具，手写 DOM）
  desktop/          Electron 外壳
  mobile/           Expo React Native
  cli/              运维 CLI
packages/
  shared-types/     跨服务类型与协议单一真相源
```

存储：默认 **file-json**，正在迁 SQLite（relational），当前 121 个业务根**全部**处于 `relational_mirror`（双写镜像）阶段。

Provider harness：Codex CLI / Claude Agent SDK / Kimi / local（确定性模拟器），跑在 local、Docker 或隔离 worker 里。

---

## 2. 执行架构（最关键的部分，优化建议必须建立在这上面）

### 2.1 两条执行路径

| | 路径 A | 路径 B |
|---|---|---|
| 名称 | AgentDagRunner 会话路径 | Runtime Worker 派发路径 |
| 做什么 | DAG 节点执行 = 建隐藏子 Session 走 conversation turn | 独立 Job 派发到 Docker worker 容器 |
| 当前地位 | **canonical** | 被 `MY_MATE_ENABLE_LEGACY_RUN_CREATION` 开关冻结退役中 |
| 沙箱 | 无（进程内） | 有（容器级 + 内核 flag） |

### 2.2 2026-09 新增的 Worker 会话轮次边界（docs/126 P0-1）

为了解决"canonical 路径没有沙箱"这个结构性问题，新增了一套**真实的 Worker 会话轮次协议**：

- `ConversationTurnJob` 契约（跨 6 个文件：control-plane 的 `runtime-protocol.ts`/`runtime-worker-hub.ts`、worker 的 `manager-client.ts`/`types.ts`、shared-types 的 `harness-contract.ts`/`runtime-protocol.ts`）
- 7 种消息：`turn.started` / `turn.delta` / `turn.tool_call` / `turn.tool_result_needed` / `turn.checkpoint` / `turn.completed` / `turn.failed`
- 抽象层 `agent-turn-dispatcher.ts`（128 行）：`AgentTurnDispatcher` 接口 + `InProcessAgentTurnDispatcher` + 三个契约断言函数
- 真实现 `runtime-worker-conversation-turn.ts`（**1,104 行**）：`RuntimeWorkerConversationTurnDispatcher`，`executionBoundary = "runtime-worker"`，capabilities 显式声明 `desktop_capability: false` / `dependency_result_reader: false`
- 路由：`app.ts:10148` 按 session metadata 的 `execution_boundary` 分流；worker dispatcher 不可用时 **fail-closed 抛错**（`runtime_worker_recovery_dispatcher_unavailable`），绝不回落进程内

**关键状态**：`config.ts` 的 `resolveAgentDagExecutionBoundary()` 在无环境变量时返回 `"control-plane-in-process"`。**即这套新架构已实现但默认关闭**，符合其设计文档的分阶段迁移计划。

### 2.3 可靠性原语（已落地）

- **lease + fencing token**：独占创建（`openSync(path,"wx")`）、单调 fencing 代号、瞬时 I/O 错误不误删健康 lease
- **worker→manager at-least-once**：`message-spool.ts` 双端落盘 + ack + 重连重放；hub 侧 event 序列 gap 检测
- **file-json 写前日志事务**：snapshot + prepared/committed 状态机 + 无法判定时 quarantine
- **Docker 容器对账**：基于容器 label 的 inventory reconciliation，孤儿容器走同一清理路径
- **按风险选执行域**：可变项目工具 → 强制 docker-worker，并把判定理由持久化供审计
- **终态守卫**：`SESSION_LIFECYCLE.terminal = ["completed","failed","cancelled"]`，在 `session-store.ts` 写入路径用 `assertLifecycleTransition` 强制，回退必须经显式 recovery
- **防篡改审计链**：`audit-store.ts` 的 `verifyAuditChain` 校验每条 hash + **每个 `previous_hash` 只能被引用一次**（防分叉）+ 单根 + 单头 + 无环
- **治理三段式**：提案→评审→应用，默认 `required_approvals: 1, allow_self_approval: false`，提案与评审用不同权限

### 2.4 沙箱现状（重要，容易被误读）

两层：
1. **容器级（真）**：`--cap-drop ALL`、`--security-opt no-new-privileges`、`--user`、`--read-only`、`--tmpfs /tmp:rw,noexec,nosuid`、`--network`、`--pids-limit`、`--cpus`、`--memory`
2. **进程内 egress 守卫（有限）**：`runtime-worker/src/egress-policy.ts`（87 行）替换 `globalThis.fetch`，三模式 `allowlist`/`none`/`unrestricted`，生产环境 unrestricted 需显式 `=1`

**该文件自己的注释写明了边界**：
> `Docker networking remains an operator-level control; this guard is not a claim that arbitrary child-process traffic can be filtered by Node.`

即 **provider CLI 和 agent 的 Bash 工具作为子进程完全绕过 fetch 守卫**。对比：OpenAI Codex CLI 用 OS 级强制（macOS Seatbelt / Linux bubblewrap / Windows 原生沙箱），三档 `read-only` / `workspace-write`（默认）/ `danger-full-access`。**my-mate 在"单进程内约束 agent 行为"这件事上弱于 Codex。**

---

## 3. 当前量化基线

| 指标 | 数值 |
|---|---|
| `services/control-plane/src/app.ts` | **25,835 行**，261 个路由注册 |
| `services/control-plane/src/routes/` | 16 个模块 |
| `apps/studio/src/app.js` | **1,392,117 字节**（约 27,500 行） |
| `apps/studio/src/styles.css` | **412,987 字节**（约 22,300 行） |
| `apps/studio/src/styles/`（新拆出） | 6 个文件，约 42 KB |
| `apps/studio/src/` 总计 | 56 个 .js 文件 |
| `services/control-plane/test/` | **209 个测试文件** |
| 测试覆盖率采集 | 已开启（`run-all.mjs` baseArgs 含 `--experimental-test-coverage`） |
| UI e2e / 验收脚本 | 20 个 |
| CI | `ci.yml` 两个 job：`quality-gate`（`npm run check` + `npm test`，PR + push main 触发）与 `verify` |
| `npm run check` 覆盖 | 8 个包（含 desktop） |
| `npm test` 覆盖 | **7 个包（不含 desktop）** |

### 3.1 趋势（三次评审对比）

| 文件 | 2026-08-21 | 2026-08-31 | 2026-09-18 |
|---|---:|---:|---:|
| `app.ts` 行数 | 24,728 | 25,202 | **25,835** |
| `app.ts` 路由 | 270 | 277 | **261** ✅ |
| `routes/` 模块 | 13 | 13 | **16** ✅ |
| `app.js` 字节 | 1,310,263 | 1,312,238 | **1,392,117** |
| `styles.css` 字节 | 404,530 | 406,113 | **412,987** |

**路由抽取终于反转了（277 → 261），但三个单体文件仍在净增长。**

---

## 4. 未解决的问题（需要优化的部分）

### 4.1 阻塞上线

| # | 问题 | 细节 |
|---|---|---|
| B1 | **34 天工作全部未提交** | `git HEAD` 停在 2026-08-15；工作区 340 个文件被改（+46,992/−17,823）+ 469 个未跟踪文件。PR 门禁是 08-31 加的，从未对这批代码生效 |
| B2 | **本机 `npm run check` / `npm test` 结果未知** | 尚未在目标平台跑绿 |
| B3 | **未做真实 Provider 网络验收** | 现有 4 条 e2e 全用本地 deterministic provider，验收文档自己写明"不等同于真实第三方 Provider 的网络验收" |
| B4 | **Artifact Worker 生产镜像可用性未验证** | 文档自述 |

### 4.2 架构层

1. **两套调度器未归并**。新增的 `workflow-authority-store.ts` 是在两者之上加的第三层互斥裁决，不是归并。
2. **这一轮沙箱硬化全部作用在正在退役的路径 B 上**，canonical 的路径 A 没有容器可选。
3. **egress allowlist 拦不住子进程**（见 §2.4）。
4. **单进程单写者单数据目录**（项目自述），不支持水平扩展、不支持多租户。
5. **存储双写长期化**：121 个根全部卡在 `relational_mirror`，`relational_only` / `compatibility_removed` 在类型上不可达，即"两个真相源"成为稳态。
6. **保留策略只覆盖 121 个持久化根里的 1 个**，这是 `data/_storage` 约 4 GB 的直接来源。

### 4.3 领域模型层

1. 执行分类法 **4 套并存**（用户面 `auto|direct|template` / `ExecutionShape` / `OrchestrationDecisionMode` / `execution-effectiveness` 新增的一套）
2. 节点表示 **7 种**，边 **4 种**，全部手写无派生关系；加字段需 7 处同步且漏一处不编译失败
3. Mission **四重表示**（`mission_spec` / `mission_spec_contract` / `mission_snapshot` / `mission_view`）同时下发，承载点从 1 处扩到 5 处
4. `types.ts` 上帝模块，389 个导出，29 套 `*Status` 词表中仅 9 套受生命周期 DSL 治理

### 4.4 生态与分发

- `plugins/` 只有 5 个内建插件，**没有 install 端点**，第三方插件唯一入口是人工拷目录
- skill source 的 `kind` 枚举里 `http`/`official`/`marketplace` 是**死枚举**，无代码按 kind 分支
- 模板 export/import/derive API 齐全，但**内置模板为零**且在 Studio 里无入口
- MCP 只实现了 tools 一个 primitive（无 resources/prompts/sampling/roots/OAuth）
- 零标准指标导出（无 OpenTelemetry / Prometheus / `/metrics`）

---

## 5. 竞品定位（实证）

| | **OpenAI Codex CLI** | **Hermes Agent**（Nous Research） | **My Mate** |
|---|---|---|---|
| 本质 | 终端编码 agent | 自改进个人 agent 平台 | Agent 执行控制面 |
| 沙箱 | **OS 级**（Seatbelt/bubblewrap/Win 原生） | 7 种 backend 含 serverless | 容器级 + 仅拦 fetch |
| 编排 | 会话内 subagent | **DAG 仅 3 个文件命中** | 持久 DAG + 人工闸门 |
| 审计链 | 无 | **0 个文件命中** | 防分叉哈希链 |
| 覆盖面 | 终端 | 6 个消息平台 + 自改进 skill 闭环 | 自建 Studio |
| 许可/分发 | OpenAI 官方 | MIT + 一行安装 | 无分发 |

> Hermes 数据来自其 2026-08-12 源码快照实测（Python 1,570,886 行 / TS 285,843 行 / TSX 175,668 行）：在其源码里 grep `previous_hash|audit_chain|hash_chain` **0 命中**，grep DAG 编排相关仅 3 个文件命中。

**结论**：my-mate 是三者中唯一同时具备"持久 DAG + 人工闸门 + 治理三段式 + 防篡改审计链 + 证据重放"的，但只在单机、且生态为零。

---

## 6. 给优化方的具体请求

请针对以下问题给出方案。**不要重复本文档已有的诊断，直接给可执行的设计。**

**Q1｜执行边界收敛**：在不破坏现有 `AgentDagRunner` 持久状态机的前提下，把 canonical 路径 A 纳入沙箱，有哪些路径？评估：(a) 让路径 A 的节点执行统一经 Worker 会话轮次协议；(b) 给进程内路径加独立的 OS 级约束；(c) 明确放弃路径 A 的隔离并在产品上标注。给出各自的迁移成本与失败模式。

**Q2｜egress 真强制**：在 Node 进程内无法过滤子进程流量的前提下，如何让 allowlist 对 provider CLI 和 agent 的 shell 工具生效？考虑：容器内 iptables/nftables 侧车、DNS 层拦截、专用 Docker 网络 + 出口代理、eBPF。给出对 Windows/macOS 开发机与 Linux 部署机的差异化方案。

**Q3｜存储双写退出**：121 个根全部卡在 `relational_mirror`，`relational_only` 在类型上不可达。设计一条可分批、可回滚、有 parity 校验的退出路径，并说明每批的验收判据。

**Q4｜分类法收敛**：4 套执行分类法如何收敛为 1 套而不破坏已持久化的历史记录？给出兼容读取策略与删除时间表。

**Q5｜单体拆分的强制机制**：`app.ts` / `app.js` / `styles.css` 在三次独立评审中每次都在增长，靠自律已证明无效。设计一套能进 CI 的机械门禁（行数上限 baseline、import 边界规则、新增路由必须进 `routes/`），要求对存量豁免、只约束增量。

**Q6｜可观测性接入**：在不引入重依赖的前提下接入 OpenTelemetry/Prometheus，覆盖哪些指标最有价值（考虑该系统的特点：长任务、DAG 节点、provider 调用、lease 竞争、存储 I/O）。

---

## 7. 本文档的边界

- 所有数字来自 2026-09-18 工作区实测。
- **未验证**：`npm run check` / `npm test` 是否通过（验证环境的 workspace 符号链接跨 Windows/Linux 挂载失效，typecheck 结果无效，需在 Windows 本机自查）。
- **未验证**：4 条 e2e 是否可复现；内置模板与扩展生态的最新状态。
- Hermes 对比基于 2026-08-12 快照，可能落后其当前版本。
