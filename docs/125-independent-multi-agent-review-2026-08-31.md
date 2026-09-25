# 独立多 Agent 复评：My Mate（含 docs/124 整改验收）

日期：2026-08-31
状态：**8/8 维度已评**（6 个由并行评审 Agent 产出，2 个由主评审在同一代码快照上补齐）
代码基线：2026-08-31 暂存快照，约 140 个文件
前序：[docs/124 独立多 Agent 评审（2026-08-23）](./124-independent-multi-agent-review-2026-08-23.md)

> 本文与 124 的关系：124 是首轮外部评审，本文是**整改验收 + 复评**。§1 是本文最重要的一节——124 的每条 P0/P1 都被拿到当前代码里逐条核对，只认 `file:line`，不认文档声称。

---

## 摘要

**这 10 天的改动是真的，而且改在了刀刃上。** 124 点名的单点根因 `SESSION_LIFECYCLE.terminal = []` 被真正修掉，并且在 `session-store.ts:71-84` 的写入路径上用 `assertLifecycleTransition` 强制执行；CI 从「只跑一条 verification」变成 PR 触发的 `npm run check` + `npm test`；worker→manager 从 at-most-once 变成双端落盘 + ack 的 at-least-once；WS 重连身份回填与 `worker.event` 身份校验补齐；Docker 容器补上 `--read-only` / `--user` / `--network` / tmpfs；Express 与 Node 的两处主版本错配对齐；direct 路线死锁改成自动升级。**24 条整改项里 11 条 fixed**——这个兑现率在单人项目里不常见。

**但三件事必须直说。**

**第一，最贵的那条没解，而且姿势变了。** 「两套调度器」没有归并：新增的 `workflow-authority-store.ts` 是在两者之上**加了第三层互斥裁决**，把路径 B 收进 `MY_MATE_ENABLE_LEGACY_RUN_CREATION` 开关冻结。后果很尖锐——**这一轮所有沙箱硬化全部作用在正在退役的路径 B 上，被宣布为 canonical 的路径 A 一条都没享受到**（`agent-dag-runner.ts` 对本地 `./runtime-protocol.js` 零引用，它的节点是进程内 conversation turn，没有容器可选）。「按风险选执行域」这个 124 认定的真实差异化能力，正随路径 B 一起被退役。

**第二，新代码引入了新 blocker。** 终态守卫上线时没有审计全部 52 处 `saveSession` 调用点，DAG 聚合路径会抛未捕获的 `LifecycleTransitionError`；workflow authority key 有两份不一致的推导实现，而 `POST /api/runs` 根本不参与互斥；egress allowlist 算出来只写进 docker label 和容器 env，**没有任何一行代码执行它**。这轮 40+ 条问题里有 21 条是新引入的。

**第三，体量在净倒退。** app.ts 24,728 → 25,202 行，`createApp` 单函数 20,708 → 21,153 行，routes/ 13 个模块只承接了 41 条路由而本体仍注册 277 条。而 `docs/122:648` 逐字声称「test runner 开启实验性覆盖率采集并报告失败文件」——`run-all.mjs:46` 里两者都不存在。**124 点名的「看板 Done 全靠自报」不但没修，还升级成了对代码的逐字虚假陈述。**

**最该做的三件事**：① 决定路径 A 的沙箱归属——要么让它走 dispatcher，要么明说 canonical 路径不隔离；② 让 egress allowlist 真正执行，或删掉 `mode:"allowlist"` 这个误导性字段；③ 把 `docs/122:648` 那条改回未完成，并给看板加一个能校验的机制。

**最该停下来的一件事**：停止新增功能面。这轮新增了 6 个模块、第 4 套执行分类法、第 7 种节点表示、2 个未登记的持久化根——而同期启动闸门恰好把「未分类根」检查关掉了。

---

## §1 docs/124 整改验收表

统计：**fixed 11 / partial 12 / not_started 8 / regressed 3**（跨维度合并，同一条被多维度评到时取最严格判定）

### ✅ 已修复（11）

| 项 | 证据 |
|---|---|
| **P0#1** SESSION_LIFECYCLE 补终态 | `domain-lifecycle.ts:274` `terminal: ["completed","failed","cancelled"]`；:281-283 三者 transitions 全空；:288-292 `recoveryTransitions` 显式；`session-store.ts:71-84` 写入路径 `assertLifecycleTransition` 强制。**残留**：回退目标是 `draft` 而非建议的 `running`；`MissionListItem` 仍复用 `SessionStatus`（types.ts:581） |
| **P0#1** Studio 停止三 store 猜终态 | `app.js:2807-2830` `canonicalWorkspaceTerminalStatus` 优先取 `workflow_runs` 的 selected/active status；:2823 注释「A projection with historical runs but no selected/active run must not close a live stream」。**残留**：词表仍前端硬编码（:2808），session.status 降为 2 级 fallback 而非删除 |
| **P0#2** CI 加 gate + 版本对齐 | `ci.yml:4` `pull_request`、:14 `quality-gate`、:44 `npm run check`、:46 `npm test`；`control-plane/package.json:38,45,46` express^4 / @types/express^4 / @types/node^22；三 workflow 全 pin 22.12.0。**残留**：check 覆盖 8 包、test 只覆盖 7 包，desktop 装了依赖从不跑测试 |
| **P0#4** WS 重连身份回填 + worker.event 校验 | `runtime-worker-hub.ts:597-599` 从 `disconnectedJobs` / 持久 dispatch 回填 activeJob；:903-916 `worker.event` 补上与 evidence 同等的身份校验 |
| **P0#6** 终态词表统一 | `domain-lifecycle.ts:203-224` WORKFLOW_RUN_LIFECYCLE、:236-257 WORKFLOW_NODE_LIFECYCLE；:195-201 词表无 `succeeded`；`TERMINAL_WORKFLOW_RUN_STATUSES` 从 `lifecycle.terminal` 派生。**残留**：`paused` 仍被折叠进 `waiting_human`（`workflow-run-projection.ts:69`） |
| **P0#8**（前半）progress 补 running/waiting | `types.ts:2971-2980` progress 现为 8 字段；`task-activity-view.js:146-154` 四个前端计数全部改读后端 |
| **P0#9** direct 死锁消除 | 全仓 grep `locked to Main Agent` 无命中；`task-execution-route.ts:96-120` 改为自动升级到 auto 并返回 `upgraded_from_direct`；`app.ts:7841-7852` 中英双语人话提示 |
| **P1#14**（交互半）按能力禁用 pause 按钮 | `app.js:5448-5455` `pauseSupported` 由 `harness_capabilities` 推导，:5465 按钮 disabled + 人话 hint |
| **P1#15** harness 退化可观测 + glm 探测 | `harness/factory.ts:157-174` `recognizedEventCount()===0` 时 `degradedHarnessFallbackCount += 1` 并 emit `kind:"degraded"` 证据带 reason；:36-3x glm 改为凭据探测 |
| **P1#21** LegacyCompatibilityKind 扩容 | `legacy-compatibility-telemetry.ts:12-20` 从 5 类扩到 8 类，124 点名的三条全部落地（`upgrade_legacy_dag_proposal` / `run_route_legacy_fallback` / `legacy_tool_alias_read`）；:38 `removal_target_version` 为**必填**字段 |
| **P2#24** OpenAPI operationId 全覆盖 | 319 个 operation / 319 个 operationId（124 基线 116/242）；`package.json:10-11` `check:openapi` + `check:openapi:routes` 已串进 `check` |

### ⚠️ 部分完成（12，只列关键残留）

| 项 | 残留 |
|---|---|
| **P0#3** spool + ack + gap 检测 | ① **evidence 通道完全没有 gap 检测**——`grep -c lastEvidenceSequence runtime-worker-hub.ts` = 0，:1022 只存 `sequence` 从不校验连续性；② **重放不按 sequence**——`message-spool.ts` 按 `created_at` 字符串排序，sequence 只做 tiebreaker；③ **没有按 job_id 分片**——:30-32 只用 message_id 打平在一个目录，job_id 存了从不参与分组 |
| **P0#5** 两套调度器归并 | 没归并，加了第三层裁决。`agent-dag-runner.ts:3164` 仍 `createSession({title:"[Sub Agent] …"})`、:3171 `hidden = true`、:3305 `turnHandler(...)`，一字未变 |
| **P0#10** OpenAPI 契约一致性测试 | `--baseline` 参数说明现存漂移被 grandfather 掉，只防新增不清旧账；且只查 route inventory 与 operationId，**不校验 schema 形状**——72 个 `additionalProperties: true` 空壳响应能全绿通过。124 点名的 `MissionSpecContract` / `SessionRecord` / `TaskActivityEvent` / `ExecutionContract` 仍 grep 命中 0 |
| **P0#12** lint 门禁 | `package.json:13,15,16` 有 `check:quality` / `lint` / `lint:staged` 且已进 PR 门禁，但 `scripts/check-quality-gate.mjs` **未暂存**，规则集无法核实——任何「禁 max-lines-per-function / import 边界」的断言目前是 [文档声称] |
| **P1#13** Docker 内核边界 | 内核 flag 真加了（见 §3.8），但 **allowlist 零执行点**（见下方 regressed 区的说明） |
| **P1#14**（实现半）pause/human-gate | `factory.ts:95-96` 能力声明一字未改，真实 provider 上仍不存在，只是从「静默失败」升级为「显式 rejected」 |
| **P1#17** 节点表示收敛 | 唯一真收敛是 `types.ts:2739` `kind: DagDefinitionNodeKind`（kind 词表统一）；但份数**从 6 涨到 7**，边从 3 涨到 4 |
| **P1#20** studio 纳入自动化 | `apps/studio/package.json:9` 有 test 且已串入根 `npm test`；但 4 个 `visual:*` 脚本在三个 workflow 中**零引用**，push main 也不跑 |
| **P2#22** 模板 export/import/derive | API 全齐（`template-store.ts:762/810/852`，且 :857-859 有跨 workspace 越权校验），但**内置模板为零**、**新 API 在 Studio 里无入口** |
| **P2#23** 拆 app.js / 导航收敛 | 导航 IA 真拆（`app.js:15612-15625` 折成 4 个 tab），但目的地数量仍 13 只是被折叠；CSS 与渲染层零拆分 |
| **P2#24**（死链） | 113 → 84 处；docs/19 已修好，剩余 81 处全在 `docs/14`。**但 `check:docs` 已在 PR 门禁里却放行了这 81 处**——门禁存在但规则不覆盖绝对路径 [推测] |
| **重启恢复** | `node-provisioner.ts:1063-1076` 新增了「worker 已重连则保留」分支；但未重连的 matched lease 仍是 `cleanupLease(..., {force: true})`（:1079），5s 宽限对默认 1500ms 重连退避只够一次重试 |

### ❌ 未开始（8）

`P1#16` mission 四重表示（`MissionSpecSummary` types.ts:185 仍在，承载点从 1 处**扩到 5 处**）· `P0#8` 后半五层 fallback（`task-activity-view.js:165` 逐字未变）· `P1#19` 三批纯函数切出 app.ts（一批未切）· 测试编排三缺陷（`run-all.mjs:46` `--test-force-exit` 原样、:58 仍不打印失败文件名）· CI 单一 ubuntu-latest（三 workflow 全文 0 处 matrix）· harness 默认 120s/8 轮（`claude-agent-sdk.ts:81,111`）· 542KB 生成物主消费者引用仍为 0（`grep -c shared-types app.js` = 0）· 多人交互（全仓无 presence/collaborat/multiplayer）

### 🔴 倒退（3）

| 项 | 事实 |
|---|---|
| **P0#11 coverage** | 代码零改动（`run-all.mjs:46` baseArgs 无 `--experimental-test-coverage`，:58 仍只有 `failed = true`），**而 `docs/122:648` 逐字声称已完成**。代码没改 + 文档虚假声称 = 比 not_started 更差，后续 session 会直接跳过这项 |
| **P1#18 执行分类法收敛** | 从 3 套变 **4 套**：`execution-effectiveness.ts:3` 新增第四套，其 `workflow` 与 `ExecutionShape.durable_dag` 指同一件事却用不同词，塌缩依赖 metadata 里的自由字符串。`OrchestrationDecisionMode` 仍无 `@deprecated`（全仓 `deprecated` 仅命中 5 次，全在 types.ts） |
| **P1#19 app.ts 拆分** | 净倒退：文件 +474 行，`createApp` 单函数 +445 行（`app.ts:4050` → 25,202），非路由闭包块 +332 行，闭包内函数 176 个。routes/ 只承接 13% 的路由 |

**另有一条制度性倒退**：`docs/122:215` 的 RS-P1-04 仍标 `Done`（验收标准「app.ts 只组装依赖」在 25,202 行面前是伪证），且 :524 新增一句明确拒绝回开的理由——把「验收标准未达成」制度化成了「不再复核」。全表 20 Done / 1 In progress / 2 Not started / 1 Blocked，Done 率 83%，无任何生成或校验机制。

---

## §2 维度评分总表

| 维度 | 本次 | 124 | Δ | 一句话判断 |
|---|:--:|:--:|:--:|---|
| 架构与运行时 | **7** | 6 | +1 | 投递可靠性与容器硬化是高质量落地，但两套调度器未归并、硬化全落在退役的那一半 |
| 协议与领域模型 | **6** | 4 | +2 | 状态机这条线真收敛了，其余每条线都在膨胀（节点 6→7、分类法 3→4、导出 381→389） |
| 存储与数据层 | **5** | 首评 | — | 设计水平高于同档，落地完成度与设计野心严重不匹配：121 个根全卡在 `relational_mirror` |
| 工程质量与可维护性 | **6** | 5 | +1 | 修的是门禁，没修的是体量；且文档出现了对代码的逐字虚假陈述 |
| 产品形态与交互 | **6** | 4 | +2 | 修好的是「已进来的用户会撞到的坑」，没修的是「新用户为什么要进来」 |
| 扩展性与生态 | **4** | 首评 | — | 内部扩展骨架质量高，但几乎没有一寸第三方可达；permission_scopes 是纯装饰 |
| 可观测·评测·治理 | **6** | 首评 | — | 评测与审计的**设计**是同类里少见的诚实，但零标准指标导出，全是自建 JSON |
| 安全沙盒·性能成本 | **5** | 首评 | — | 容器硬化与 SSRF 防护扎实，但 egress allowlist 零执行、身份校验有 fail-open 默认 |

---

## §3 逐维度详评

### 3.1 架构与运行时 — 7/10（↑1）

**核心判断**：这轮改动质量高。`message-spool.ts` + `runtime-worker-hub.ts:902-990` 把投递从 at-most-once 变成 at-least-once；`registerWorker` 回填身份；`worker.event` 补校验；容器补上四类内核 flag。但 `workflow-authority-store.ts` 是**互斥裁决层而非归并**——它把 legacy Run 创建收进 `MY_MATE_ENABLE_LEGACY_RUN_CREATION`（`app.ts:16422/16602/23584`），本质是「冻结路径 B + 加互斥锁」。

**优势**（新增，带证据）
- `execution-authority.ts:6-10` 把权威归属写成代码常量而非文档：`{ agentDag: "agent-dag-orchestrator", runtime: "runtime-worker-dispatch", legacyRunCreation: "retired-unless-test-fixture" }`——**方向写进了代码**，这比写进 ADR 强
- `runtime-worker-network-policy.ts:78-80` 生产环境 + bridge + 未显式 opt-in 直接 throw：`"Production Runtime Workers require a dedicated network or explicit unrestricted egress opt-in."`——**fail-closed 默认**，做对了
- `node-provisioner.ts:1063-1076` 重启保留分支：worker 已重连且 job 处于活跃态则不清理

**问题**

🔴 **[blocker] 硬化全落在正在退役的那一半。** 路径 A = `agent-dag-runner.ts:3164-3305` 建 hidden 子 Session 走 conversation turnHandler，全程不碰 runtime-worker。核实：`agent-dag-runner.ts` 里唯一的 runtime-protocol 引用是 `:56 import type { UsageSummary } from "@my-mate/shared-types/runtime-protocol"`——**类型导入，来自 shared-types 包，不是本地 `./runtime-protocol.js`**。风险路由逻辑所在的本地模块只有 `node-provisioner.ts:36` / `worker-runtime-dispatcher.ts:19` / `runtime-worker-hub.ts:23` 消费。**失效场景**：用户在 canonical 路径上跑一个会改项目文件的节点，`resolveExecutionTarget` 的「可变项目工具 → 强制 docker-worker」不会触发，因为那段代码根本不在这条路径上。

🆕 **[high] egress allowlist 是纯标签。** 独立复核确认：`node-provisioner.ts:663-664` 写成 docker label、:699 写成容器 env `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST=...`，而 `services/runtime-worker/src` 下**零消费者**。`RuntimeWorkerNetworkPolicy.mode` 的 `"allowlist"` 取值没有任何执行语义。**失效场景**：运维配了 allowlist、看到 `mode:"allowlist"`、以为出网被限制了，实际容器在指定 Docker 网络里可任意出网。

🆕 **[high] spool 重放顺序不由 sequence 决定。** 按 `created_at` 毫秒字符串排序 + 目录读取顺序 + 两个独立计数器混用。**失效场景**：同毫秒内的两条 evidence 重放顺序可颠倒，而 Hub 侧对 event 有 `event_sequence_gap` 强制契约——顺序错乱会触发本不该触发的 gap。

🆕 **[high] spool 满时 `persistWorkerMessage` 裸抛，而 `send()` 无 try/catch。** manager 长时间不可达会把 worker 从「降级运行」变成「崩溃」。

🆕 **[high] manager 侧一条永远填不上的 gap 记录会永久锁死该 worker 的派发能力**，无过期无清理。

🆕 **[medium] authority claim 的 fence 校验 fail-open**：持久 claim 只在进程内 Map 有条目时才校验，进程重启后 Map 为空，写路径不再校验 authority。

🆕 **[medium] `POST /api/runs/:runId/reruns` 绕过双重闸门**，且这条路径上的 Run 不申请 authority claim。

🆕 **[medium] authority claim 用无过期的 mkdir 目录锁 + 忙等自旋**，进程在 action 中途被 kill 会永久锁死该 workflow 的调度权威。

### 3.2 协议与领域模型 — 6/10（↑2）

**核心判断**：+2 全部来自终态治理这一条线，它是真修了且在写入边界强制。其余每条线都在膨胀。

**问题**

🆕 **[blocker] 终态守卫上线时没有审计全部 52 处 `saveSession` 调用点。** 只有 2 处带 recovery，DAG 聚合路径会把已终态 Session 写成 `waiting_human`，`app.ts:10292` 会抛未捕获的 `LifecycleTransitionError`。**这是典型的「守卫装对了但没扫调用点」**——修 blocker 时引入了新 blocker。

🆕 **[blocker] workflow authority key 有两份不一致的推导实现，且 `POST /api/runs` 走的路径根本不参与互斥。**

**[high] OpenAPI 增长 2,130 行主要是空壳**：281 条 path 里 72 个响应是 `type: object / additionalProperties: true`，179 个写操作只有 80 个有 requestBody。路径覆盖率上去了，契约信息量没上去。

**[high] mission 四重表示承载点从 1 处扩到 5 处**（types.ts:600-606、:620-623、:63x…）。

🆕 **[high] 执行分类法 3 → 4 套**，新增那套靠自由字符串匹配做塌缩。

**[medium] 终态词表统一了但硬编码副本没清**：全仓 37 处仍在字面量比较 `completed/failed/cancelled`。

### 3.3 存储与数据层 — 5/10（首评）

**核心判断**：设计水平明显高于同档产品——file-json 有带 snapshot/digest/quarantine 的写前日志（`storage-backend.ts:303-341`、:354-383），conversation 事件有热冷分层 + 段哈希 + 保留空洞可观测（`conversation-event-store.ts:372-465`），relational cutover 有 backfill/parity/quarantine/lease 四道闸门和 121 条持久化根登记表。**但落地完成度与设计野心严重不匹配。**

**问题**

🔴 **[blocker] 保留策略只覆盖 121 个持久化根里的 1 个。** 其余 120 个（含 agent-dag-events / agent-dag-evidence / agent-runs / node-runs / session-messages）无保留策略——这直接解释了 `data/_storage` 为什么是 4 GB。

**[high] 两个 Event Store 对同一件事采取相反的事务纪律**：`conversation-event-store.ts:548` 把镜像写包进事务，`agent-dag-event-store.ts:293-302/316-334` 同样的 5 次镜像写完全裸奔。崩溃即产生序号空洞或撕裂镜像。

**[high] 而 rollback 路径（`relational-cutover.ts:630-643`）只翻 phase、不校验 parity**——会把撕裂镜像直接扶正为权威。这两条叠加是本维度最危险的组合。

**[high] cutover 状态机只能走到一半**：`relational-cutover.ts:75` 的 `targetPhase` 类型上就不允许 `relational_only` / `compatibility_removed`，121 个根全部固化为 `relational_mirror`——正是 `docs/123:25` 自己警告的「JSON 模型和关系模型长期并列成为两个真相源」。

🆕 **[high] 这 10 天新增了 2 个未登记的持久化根**（workflow-authority-claims / runtime-worker-spool，`config.ts:70,88`），**而同期启动闸门恰好把「未分类根」检查关掉了**（`relational-runtime-gate.ts:113,204`）——新代码打穿了旧闸门。

**[high] 事务原语用得反了**：用在了内存里就能重算的编排决策上（agent-dag-runner 10 处），没用在跨「关系表 + JSON 镜像」两个衬底的那几处写。

**[high] 删除路径双向不完整且非事务**：`deleteSession` 删关系行但只清 3 个 JSON 子目录；`removeAgentDagDraft` 只删 JSON 完全不碰关系表。

### 3.4 工程质量与可维护性 — 6/10（↑1）

**核心判断**：修的是门禁，没修的是体量。

**优势**：类型纪律保住了——全量 staged `.ts` 中 `as any` / `@ts-ignore` / `@ts-expect-error` / `: any` 全部为 0，TODO/FIXME/HACK/XXX 各为 0。新代码本身质量高（`runtime-worker-network-policy.ts` 93 行纯函数、`execution-authority.ts` 23 行 seam）。

**问题**

🆕 **[high] `docs/122:648` 对代码作出逐字虚假陈述**（声称已开覆盖率采集和失败文件名报告，两者在 `run-all.mjs` 里都不存在）。这比未完成更有害。

**[high] app.ts 拆分净倒退**（数字见 §1 倒退区）。

🆕 **[high] 两套分布式锁并存**：`workflow-authority-store.ts` 与 `agent-dag-lease-store.ts` 是 API 逐一对应的两套锁，`agent-dag-runner.ts:40-53` 同时 import 两套，同时持有两套生命周期。

🆕 **[medium] `/health` 端点把架构自评硬编码成常量返回给客户端。**

**[high] coverage 仍是绝对零**，而 `.gitignore` 已经为它预留了目录——工具链的位置空着。

### 3.5 产品形态与交互 — 6/10（↑2）

**核心判断**：真动了刀——mobile 从遗留 Run 迁到 AgentDag Workflow + Gate（`app.ts:5216-5348`）、direct 死锁消除、progress 补齐、导航折成 4 个 tab、模板补 5 个端点。**卡在 6 的原因**：修好的都是「已经进来的用户会撞到的坑」，没修的是「新用户为什么要进来」。

**问题**

🆕 **[high] mobile inbox/home 是 O(n²)**：对每个根 DAG 构造完整 detail（含 500 条事件的 timeline 投影）且内部再次全量扫 roots，被 home 无条件调用（`app.ts:5218 → 5055`）。**被拖慢的恰好是「打开手机 App 的首屏」。**

🆕 **[high] mobile Home 的 overview 建在 `slice(0,20)` 截断集上**（`app.ts:5001`），却与未截断的 inbox 计数同屏并列。

🆕 **[high] `/api/execution-effectiveness` 的核心指标由生产不再写入的 Run 记录喂养**（`execution-effectiveness.ts:55-61`），生产上结构性恒 null。

**[high] 首次使用成本原地未动**：零内置模板（空态仍是 `app.js:19231` 的 "No published workflow templates are available."），刚加的 export/import/share API 在 Studio 里完全没有入口。

**[high] 首屏引导文案是全仓术语密度最高的用户可见文本**：`app.js:20352` "Review the MissionSpec and DAG proposal"、:20355 "Generate a DAG proposal or plan route before handing work to subagents."

🆕 **[medium] Studio Inbox 不含 Workflow Gate，与 mobile 形成方向相反的新不一致。**

### 3.6 扩展性与生态 — 4/10（首评）

**核心判断**：有一套质量高于单人项目平均线的**内部**扩展骨架（Capability Registry 单一注册面 + ajv 校验 + 每工具执行策略/熔断 + harness 能力协商真的贯通到 UI 按钮禁用），但**几乎没有一寸是第三方可达的**。

**问题**

**[high] `permission_scopes` 是纯装饰**：manifest 校验、descriptor 存储、Studio diff 三处都在，**执行路径上零个检查点**。

**[high] 权限模型倒置**：最危险的扩展入口（进程内 require）比最安全的（stdio MCP 子进程）门槛更低——in-process plugin 只要 `registry.manage`，而 stdio MCP 被 Desktop attestation 挡住。

🆕 **[high] `subagent-provider.ts` 不是 provider seam**：`providerId` 是字面量类型 `"native-agent-dag"`，五个方法里只有 `spawn` 有调用点，且 `conversation-tools.ts` 保留了一条完整重复的 inline 分支。

**[high] 分发通道整条不存在**：plugin 管理面只有 list/enable/disable/reload 四条路由，**没有 install 端点**；skill source 的 `kind` 枚举里 `http`/`official`/`marketplace` 是**死枚举**——没有任何代码按 kind 分支，全部当本地目录处理（fail-quiet）。

**[medium] MCP 只实现了 tools 一个 primitive**：无 resources / prompts / sampling / roots / elicitation / list_changed / OAuth。

**[medium] 无任何版本协商**：`descriptor.version` 被存储但从不比较。

**[medium] 新增一个 provider harness 要改 8 个文件约 12 处**，且 UI 条件是硬编码字符串比较。

### 3.7 可观测·评测·治理 — 6/10（首评）

**核心判断**：评测与审计的**设计**是同类产品里少见的诚实，但运维可观测性几乎为零。

**优势**
- **审计哈希链是真的**：`audit-store.ts:22` `digest = sha256(JSON.stringify(event))`，:108 `previous_hash`，:117-136 `verifyAuditChain` 不只校验每条 hash，还校验**每个 previous_hash 只能被引用一次**（:127 `> 1 return false`，防分叉）+ 单根 + 单头 + 无环。这是正经的防篡改链，不是加个 hash 字段了事
- **治理三段式默认值是安全的**：`governance-store.ts:88-89` `required_approvals: 1, allow_self_approval: false`；:198 提案与评审用**不同权限**（`registry.manage` vs `governance.review`）
- **judge 错误不污染任务判定**：`evaluation-engine.ts:204-215` judge 失败 → `quality_verdict: "error"` + 一条 `check_id: "quality.model_evaluator"` 的 finding，**从不变成任务失败**。设计正确
- **replay 保真度是诚实的**：`replay-engine.ts:204-214` `eventCompleteness` 在无 initial plan / legacy route / 零事件时返回 `legacy_partial`，:245-249 据此把 verification 判为 `partial` 而非 `pass`——**不假装能精确重建**

**问题**

**[high] 零标准指标导出。** 全仓 grep `opentelemetry|otel|prom-client|prometheus|/metrics` **无命中**。所有可观测性都是自建 JSON 落在数据目录里，无法接入 Grafana / Datadog / 任何现成告警。对一个宣称「可审计的企业级 Agent 执行」的产品，这是最大的落差——审计做到了，运维监控是零。

**[medium] EvaluatorOutput 契约与引擎实现不一致**：`evaluator-registry.ts` 声明 `quality_verdict: "pass" | "fail" | "not_evaluated"`，而 `evaluation-engine.ts:204/295` 会写入 `"error"`——引擎的联合类型比 provider 契约宽，第三方 evaluator 无法表达 error。

**[medium] 成本归因未取证**：`types.ts:2788` 有 `estimated_cost_usd`、:2634 有 `max_cost_usd`，`evaluation/pricing/` 目录存在但**未暂存**，定价目录的完整性与「未知定价为 null」的实际行为本轮无法核实 [暂存缺失]。

**[medium] scorecard 的 14 项检查未取证**：`evaluation/checks/` 目录未暂存，「pipeline-v1 14 checks」是 [文档声称] [暂存缺失]。

### 3.8 安全沙盒·性能成本 — 5/10（首评）

**优势**
- **容器硬化这轮补得扎实**：`node-provisioner.ts:668-680` `--cap-drop ALL` + `--security-opt no-new-privileges` + `--user` + `--read-only` + `--tmpfs /tmp:rw,noexec,nosuid` + `--network` + `--add-host host.docker.internal:host-gateway`；:749-751 `--cpus` / `--memory` / `--pids-limit`。这套组合比 124 时期强了一个档次
- **SSRF 防护是正经做法**：`web-network.ts:17` 阻断 `.localhost/.local/.lan/.internal/.home/.test` 后缀；:35-42 私网 CIDR 表（10/8、127/8、169.254/16、192.168/16…）；:229-230 的错误文案是「The URL **resolves to** a private…」——说明检查发生在 **DNS 解析之后**，能防 DNS rebinding。这一点很多成熟产品都做错
- **HMAC 身份校验做对了**：`request-security.ts:88` 用 `timingSafeEqual`；:94-96 `issued_at` 5 分钟窗口；:99 校验 selected_workspace 必须在 memberships 里

**问题**

🔴 **[blocker] egress allowlist 零执行**（详见 3.1）。

**[high] 身份校验有 fail-open 默认。** `request-security.ts:78-82`：当 `allowDevelopmentIdentity !== false` **且未配置 internal secret** 时，直接用请求头 `x-my-mate-workspace-id` 构造 `developmentContext` 并放行。**失效场景**：运维忘配 `MY_MATE_INTERNAL_AUTH_SECRET` 就把 Control Plane 暴露到内网 → 任意调用方设一个 header 就能拿到任意 workspace 的完整权限，且**不会有任何报错**。应改为 fail-closed + 显式 `MY_MATE_ALLOW_DEV_IDENTITY=1` 才开。

**[high] 两个密钥存储的失败姿势不一致。** `provider-secret-store.ts:52-55` 未配置 `MY_MATE_PROVIDER_SECRET_KEY` 时**抛错**（fail-closed，正确）；而 `mcp-secret-store.ts:40-54` `localMasterKey()` 会**自动生成 32 字节随机密钥写进 `MCP_SECRETS_DIR` 里**（mode 0600、flag wx），就放在被加密的密文旁边。**失效场景**：拿到数据目录 = 同时拿到密文和密钥，MCP 凭据的静态加密退化为混淆。同一个仓库里两种相反的失败哲学。

**[medium] `decodeConfiguredKey` 对任意字符串做 `sha256` 兜底**（`mcp-secret-store.ts:37`），且 mcp 侧**没有** provider 侧那个 `MINIMUM_MASTER_KEY_LENGTH` 检查——弱口令会被静默接受。

**[medium] `bypassPermissions` 仍在**（`claude-agent-sdk.ts:109`）。内核层现在有 `--read-only` 兜底了，比 124 时强，但 workspace 挂载点仍可写，进程内的 `scoped-workspace` 约束依然可被 Bash 绕过。

**[low] `web-network.ts:12` 硬编码一个 Chrome UA 字符串**冒充浏览器。功能上无害，但会让目标站点无法识别真实客户端。

**性能**：`long-task-budget-clock` 与 `provider-circuit-breaker` 两个模块在 control-plane 其余代码里 **grep 无调用点**——预算与熔断是否真实生效本轮**未能证实** [可能暂存缺失，需作者自查]。

---

## §4 对标定位

⚠️ **本节为降级产出**：本轮竞品调研 Agent 因额度中断未执行，以下位置判断沿用 docs/124 的调研结论，**未经 2026-08 官方来源复核**，请按 medium confidence 使用。

| 维度 | vs 可视化工作流平台（n8n/Dify/Coze/Flowise/Langflow） | vs 平台型 Agent 控制面（Devin/Cursor BG/OpenHands/Linear/Claude Agent Platform） |
|---|---|---|
| 持久执行与恢复 | **领先**（fencing lease + WAL + at-least-once，那几家基本没有） | 落后 Devin/Cursor（无快照/fork/长挂起），与 OpenHands 持平 |
| 沙箱隔离 | **领先**（这轮补完内核 flag 后） | 与 OpenHands 持平；但 canonical 路径不享受 |
| 治理与审计 | **明显领先**（三段式 + 防分叉哈希链，那几家无对应物） | 领先或持平；这是最真实的差异化 |
| 运维可观测 | **落后**（零 OTel/Prometheus，n8n/Dify 都有现成面板） | 落后 |
| 生态与分发 | **落后一个数量级**（零 install 端点、零内置模板） | 落后 |
| 上手成本 | **落后一个数量级**（空态需手搓一张图） | 落后（自建 13 目的地 Studio vs 寄生已有工作流） |
| 水平扩展 | 落后（单进程单写者单数据目录，项目自述） | 不可比 |

---

## §5 战略判断

**五条自认壁垒的复核**（结合本轮代码证据）：

| 自认壁垒 | 复核结论 |
|---|---|
| ① 持久 AgentDag + lease/fencing/checkpoint/重启续跑 | **成立且这轮变强**。但恢复语义仍是「把摘要塞回 prompt」，不是确定性重放，不应与 Temporal 并列 |
| ② Human Gate + Reviewer + 受控 rework | **半成立**。协议层成立，但真实 provider 上 pause / native gate 仍不存在（`factory.ts:95-96`），只有 `local` 模拟器支持 |
| ③ 治理三段式 + 审计哈希链 | **成立，且是五条里最硬的一条**。`verifyAuditChain` 的防分叉校验是正经实现，同类产品罕见 |
| ④ Evidence V2 + Trace + Replay + Scorecard | **成立**。replay 诚实标 `partial`、judge 错误不污染任务判定——这些是判断力，最难抄 |
| ⑤ 按风险选执行域 | **正在失效**。逻辑完好但只挂在被退役的路径 B 上，canonical 路径没有等价能力 |

**真实壁垒**：③ 治理审计、④ 证据诚实性、① 投递与恢复原语。这三条是「踩过坑才写得出」的东西。

**伪壁垒**：⑤（正在随路径 B 退役）、② 的一半（协议有、实现无）。

**结构性劣势**（不是 bug，是定位代价）：单机上限 = 一台机器；自建 Studio 逆势于「寄生已有工作流」的行业趋势；生态为零是分发问题不是工程问题。

**最可行定位**：不要和 n8n/Dify 比生态，也不要和 Devin 比云沙箱。这个项目真正稀缺的是**「可审计、可重放、有治理闸门的单机 Agent 执行」**——即那些不能把代码和数据交给云端、又需要留下合规痕迹的场景。③④① 三条壁垒恰好全部指向这个定位。

---

## §6 行动清单

### 继续做（P0）

1. **决定路径 A 的沙箱归属**（L）。二选一：让 `AgentDagRunner` 的节点执行经 `RuntimeDispatcher` 派发（从而继承风险路由与容器隔离），或在文档与 UI 上明说 canonical 路径不隔离。**现状是最坏的第三种：宣称有隔离，而 canonical 路径没有。**
2. **让 egress allowlist 真正执行，或删掉它**（M）。要么在 worker 侧按 env 装一层出网拦截，要么用 Docker 网络 + iptables 侧车，要么把 `mode:"allowlist"` 这个字段删掉——**留着一个不执行的安全标签比没有更危险**。
3. **审计全部 52 处 `saveSession` 调用点**（M）。终态守卫已上线，现在 `app.ts:10292` 会抛未捕获异常。
4. **统一 workflow authority key 推导，并把 `POST /api/runs` 纳入互斥**（S）。
5. **spool 三修**（S）：重放按 `sequence` 排序、`persistWorkerMessage` 包 try/catch、给 manager 侧 gap 记录加过期清理。
6. **身份校验改 fail-closed**（S）：未配 secret 时拒绝启动或拒绝请求，开发模式改为显式 `MY_MATE_ALLOW_DEV_IDENTITY=1`。
7. **把 `docs/122:648` 改回未完成，把 RS-P1-04 退回 In progress**（S）。并给看板加一个能校验的机制——哪怕只是一个脚本检查「声称完成的项，其验收标准里提到的 grep 断言是否成立」。
8. **给 120 个无保留策略的持久化根补策略**（M）。4 GB 数据目录的直接来源。
9. **补 evidence 通道的 sequence gap 检测**（S）。event 有、evidence 没有。

### 继续做（P1）

10. 统一两个 Event Store 的事务纪律；rollback 前加 parity 校验（M）
11. 把新增的 2 个持久化根登记进 inventory，并把「未分类根」启动检查打开（S）
12. 开 coverage 采集（两行）+ `runFiles` 打印失败文件名（两行）（S）
13. mcp-secret-store 改为与 provider 一致的 fail-closed，或至少加最小长度校验（S）
14. mobile inbox/home 去 O(n²)：detail 投影改懒加载，overview 与 inbox 用同一口径（M）
15. 补 3-5 个内置 published template + 在 Studio 暴露 import/derive 入口（M）——这是「新用户为什么要进来」的唯一低成本解
16. `permission_scopes` 加执行检查点，或明确标注为「声明式元数据，不做强制」（M）
17. 接一层 OTel/Prometheus 导出（M）——审计链已经很强，运维监控是零，这个落差最不划算

### 停止做（这一条和上面同样重要）

- **停止新增执行分类法**。已经 4 套了。新增第 5 套之前先删掉一套。
- **停止新增节点/边类型表示**。已经 7 种节点、4 种边。
- **停止在 app.ts 里新增路由**。这轮 +7 条。新路由一律进 `routes/`。
- **停止在没有登记 inventory、没有保留策略的情况下新增持久化根**。
- **停止把未完成项标 Done**。这条的代价是复利的——每一条虚假的 Done 都让下一次评审、下一个 session、下一个接手的人多付一次核实成本。

---

## 附录

### A. 本轮独立复核过的关键结论

以下结论由主评审在评审 Agent 之外**独立用 grep 复核**，非转述：
- `ci.yml` 确有 `quality-gate` job 跑 `npm run check` + `npm test`，`on: pull_request` ✅
- `domain-lifecycle.ts` 确有 9 套 lifecycle，含新增的 WORKFLOW_RUN / WORKFLOW_NODE ✅
- `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST` 在 `runtime-worker/src` 下**零消费者** ✅
- 全仓 `opentelemetry|otel|prometheus|/metrics` **零命中** ✅
- `audit-store.ts:117-136` `verifyAuditChain` 确含防分叉校验 ✅
- `request-security.ts:78-82` 确有未配 secret 时的 dev 放行分支 ✅
- `app.ts` 25,202 行 / 277 路由 / `createApp` 起于 :4050 / 闭包内函数 176 个 ✅

### B. 已修正的误判

- 评审 Agent 称「`agent-dag-runner.ts` 对 `runtime-protocol.js` 零引用」。**精确化**：该文件确有 1 处 runtime-protocol 引用（:56），但那是 `import type { UsageSummary }`，来自 `@my-mate/shared-types/runtime-protocol` 包，**不是**承载风险路由的本地 `./runtime-protocol.js`。结论成立，措辞已修正。

### C. 覆盖边界（引用本文时请一并引用）

1. **只暂存了仓库子集**（约 140 文件）。未暂存且影响判断的关键文件：`scripts/check-quality-gate.mjs`、`scripts/run-verification.mjs`、`scripts/check-openapi-*.mjs`、`evaluation/checks/`、`evaluation/pricing/`、`notification-projector` 的部分消费点、`apps/studio/src/` 的多数已抽出模块、`apps/desktop/`、`apps/cli/`。**凡依据是「文件不存在 / grep 无命中」的缺陷判断，若该文件不在暂存清单内，正文已标 [暂存缺失]，不应视为缺陷。**
2. **§4 对标为降级产出**：竞品调研 Agent 本轮未执行，位置判断沿用 124，未经 2026-08 官方来源复核。
3. **对抗性校验 Agent 本轮未执行**。主评审对最高风险的一类结论（remediation_audit 中判 fixed 的项、以及所有安全断言）做了独立 grep 复核，见附录 A；其余结论未经第二轮反驳。
4. 行号基于 2026-08-31 快照，可能随后续提交漂移。

---

*本文的 8 个维度中，6 个由独立并行评审 Agent 在同一代码快照上产出，2 个（可观测·评测·治理、安全沙盒·性能成本）由主评审补齐。所有 `文件:行号` 引用均来自实际 grep/读取，非模型记忆。*
