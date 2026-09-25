# 独立多 Agent 评审：My Mate vs 可视化工作流平台 / 平台型 Agent 控制面

日期：2026-08-23
状态：**阶段一（4/8 维度已完成）**，其余维度与竞品调研续跑中
方法：8 个维度评审 Agent + 2 组竞品调研 Agent 并行，再由 2 个对抗性校验 Agent 反驳，最后综合
证据基线：2026-08-21 从 `C:\project\my-mate` 暂存的 106 个文件子集（36 份设计文档 + 60 余个核心源文件 + OpenAPI + CI 配置，5.4 MB）
用途：给出一份**不依赖项目自述**的外部判断，与 docs/121 的自评互为对照

> 本文与 [docs/121](./121-agent-harness-comparison-and-runtime-simplification-2026-08-16.md) 的关系：121 是自评 + 架构决策，本文是外部复核。凡本文结论与 121 冲突之处，均已给出 `文件:行号` 级代码实证。**发现 3 条 ADR 与代码不符**，见 §5.2。

---

## 1. 摘要

My Mate 的真实资产不在「它做了多少功能」，而在**少数几处远超同档产品的底层正确性工程**：`agent-dag-lease-store.ts` 的独占创建 + fencing token（且注释明确「瞬时读失败不得删除健康 lease」）、`storage-backend.ts` 的写前日志事务带 quarantine、`node-provisioner.ts` 基于容器 label 的孤儿对账、`runtime-protocol.ts` 把「可变项目工具 → 强制 docker-worker」做成显式风险路由并持久化理由。这些东西 Dify / Coze / Flowise / Langflow 一个都没有，差距是数量级的。

它的真实问题也不在「代码太多」，而在**三层脱节**：

1. **ADR 与代码脱节**——121 宣布「唯一调度器」，代码里有两套互不相交的调度器；121 宣布「前端不得推断终态」，Studio 正在用 3 个 store 猜终态；121 宣布「兼容面必须有退出条件」，179 处 legacy 里只有 5 处接入了 telemetry。
2. **看板与现实脱节**——docs/122:214 把「app.ts 只组装依赖」标为 Done，同一文档 :506 自认未达成；用 121 的基线对比 5 天后实测，app.ts 只掉 216 行（−0.9%），styles.css 反而涨了 38 行。
3. **能力与可达性脱节**——pause / human-gate 只有不调用模型的 `local` 模拟器支持；Expo mobile 整个建在生产环境不再写入的遗留 Run 模型上，唯一价值场景（审批）在生产链路上恒为空。

**最该做的三件事**：
1. 先承认并归并两套调度器（或明确划界），在此之前任何 runtime 优化都在给分叉加固。
2. 给 `SESSION_LIFECYCLE` 补真实终态、统一终态词表——这是一条 10 行的改动，却是 SSE 挂死、进度数字打架、卡片误冻结等一串问题的共同根因。
3. 给 CI 加一个真正跑 `npm run check` + `npm test` 的 gate，并修掉 Express 4 配 `@types/express@5`、Node 22 配 `@types/node@24` 两处主版本错配——现在唯一存在的门禁正被自己的依赖错配掏空。

---

## 2. 维度评分总表

| 维度 | 评分 | 一句话判断 | 相对可视化工作流平台 | 相对平台型 Agent 控制面 |
|---|---|---|---|---|
| 架构与运行时 | **6/10** | 底层持久化原语达到「认真写过分布式」的水平，但「唯一调度器」不成立，且控制协议核心能力从未在真实 provider 上端到端成立 | 领先（数量级） | 落后（Devin/Cursor 为代际差） |
| 协议与领域模型 | **4/10** | 有一套业界少见的可执行生命周期 DSL，也有一片失控的类型平原；用户可见对象没有终态 | 落后 | 落后 |
| 工程质量与可维护性 | **5/10** | 代码本身比守护它的流程干净得多：零 `as any`，也零 lint / 零 coverage / PR 不跑测试 | 落后 n8n/Dify，领先 Flowise/Langflow | 不可比（闭源） |
| 产品形态与交互 | **4/10** | 执行层收口是真的，产品层收口是假的；移动端在生产上不可用 | 落后（上手曲线差一个数量级） | 落后（自建界面 vs 寄生已有工作流） |
| 存储与数据层 | 待补 | — | — | — |
| 扩展性与生态 | 待补 | — | — | — |
| 可观测·评测·治理 | 待补 | — | — | — |
| 安全沙盒·性能成本 | 待补 | — | — | — |

---

## 3. 实测基线校正（对 docs/121 §3.2）

| 项 | docs/121 记录（08-16） | 本次实测（08-21） | 变化 |
|---|---:|---:|---:|
| Control Plane `app.ts` | 约 24,944 行 | **24,728 行**（1,059 KB） | −216（**−0.9%**） |
| `app.ts` 路由数 | 298 | **270** | −28（−9.4%） |
| Studio `app.js` | 约 27,016 行 | **25,960 行**（1,310 KB） | −1,056 |
| Studio 顶层函数 | 879 | **633** | −246（−28%） |
| Studio `styles.css` | 约 21,871 行 | **21,909 行**（404 KB） | **+38（反向增长）** |

121 未记录、本次补充的数字：

- `services/control-plane/data/_storage` 实际占用 **约 4 GB**；`agent-binding-snapshots` **454 个文件**
- `services/control-plane/src` 约 **200 个 .ts**；`test` 约 **165 个测试文件**（`app.test.ts` 313 KB、`agent-orchestration.test.ts` 251 KB）
- `types.ts`：4,893 行 / **381 个导出**（280 interface + 101 type）/ **29 套 `*Status` 词表**（仅 7 套被治理）
- `openapi/control-plane.openapi.yaml`：10,441 行 / **517 schema** / **208 path**；实现侧约 242 操作，仅 **116 个有 operationId**
- `packages/shared-types/src/generated/control-plane.ts`：542 KB 生成物，**Studio 引用次数 0**

**关键读法**：路由掉 9.4% 而行数只掉 0.9%，说明抽出去的 13 个 route 模块几乎全是薄查询 handler 与兼容层，`app.ts` 里那 11,746 行领域块一行未动。**「2/5 领域完成」不能线性外推为 40% 进度**——剩下的 139 个 POST mutation 与 186 个闭包内函数耦合在同一作用域，抽取难度递增。

---

## 4. 逐维度详评

### 4.1 架构与运行时 — 6/10

**核心判断**：底层持久化原语（fencing lease、WAL journal、Docker label 对账、风险路由、证据脱敏）的工程质量明显高于可视化工作流平台这一档。但 ADR-AH-01 声称的「唯一调度器」在代码里不成立，且整个 Manager/Worker 控制面的核心能力只有模拟器支持。定位上它是一个**做得很扎实的单机持久化 Agent 控制面**，不是 Temporal 式持久执行，也还不是 Devin/OpenHands 那种云端 sandbox 平台。

#### 优势

| 能力 | 证据 | 是否构成壁垒 |
|---|---|---|
| 真 lease + fencing token（独占创建 `openSync(path,"wx")`、单调 fencing 代号、瞬时 I/O 错误不误删健康 lease） | `agent-dag-lease-store.ts:151-158`；:145-148 注释「A transient read failure … must NOT delete a healthy lease」；:270-283 `assertAgentDagLeaseFence` 双匹配 | 不是壁垒（n8n/Temporal 有等价物），但高于 Dify/Coze/Flowise/Langflow——那几家重复执行只靠数据库行锁或干脆不防 |
| 跨进程取消走 lease 上的 `cancel_requested_at` + 心跳轮询，而非进程内 AbortController；renew 区分 mismatch（立即致命）与 unreadable（累计才致命） | `agent-dag-runner.ts:1949-1982` | 不是壁垒，但是把 pause/cancel 做对的必要条件；AutoGen/CrewAI/Langflow 无任何等价语义 |
| file-json 后端有真正的写前日志事务：snapshot + operations、prepared/committed 状态机、无法判定则 quarantine 并要求人工恢复 | `storage-backend.ts:303-336`、:354-383 `preparedJournalDisposition`、:386-392 `quarantineJournal` | 对文件存储后端算罕见的严谨度，但正在迁 SQLite，这份工程量会被丢掉 |
| Docker worker 基于容器 label 的真实 inventory reconciliation；manager-id 由 DATA_DIR 哈希导出（重启稳定、跨数据目录隔离）；孤儿容器构造成 orphan lease 走同一清理路径 | `node-provisioner.ts:772-786`、:1021-1040、:261-266 | 比 n8n queue mode 的进程清理更完整，是 OpenHands 级别的 runtime 卫生 |
| **按风险选执行域**：可变项目工具 → 强制 docker-worker 并覆盖调用方请求的 local，且把 `reasons[]` 一起持久化供审计 | `runtime-protocol.ts:137-141`、:148-150 | **真实差异化**。这是 Cursor Background Agents / Devin 才有的思路，Dify/Coze/n8n 完全没有 |
| 证据降级是被打标签的降级：合成证据一律带 `synthetic:true`，usage 不可得时显式 `availability:"unavailable"` + reason；密钥脱敏 + 32KB 溢写 | `synthetic-evidence.ts:19`、:63-72、:76-92；`evidence-normalizer.ts:13-18` | 本仓最好的设计决策之一——**把「我不知道」编码进数据模型而不是编造 0**。Dify/Coze 的 token 统计经常是编的 |
| 架构文档没有掩盖单机限制 | `docs/99:139`「当前部署模型是单进程、单写者、单数据目录……不是水平扩展架构」 | 诚实不是壁垒，但它让下面所有缺点的性质从「欺骗」降为「未做」 |

#### 问题

**[blocker] ADR-AH-01 与代码不符：存在两套完整、互不相交的调度器**

- 文档声称：`docs/121:175`「AgentDagRunner 是持久 Workflow 的唯一调度器。任何 Provider、SDK、Harness 或 Plugin 都只能作为能力实现，不得拥有平行 DAG 状态。」
- 路径 A：`app.ts:10146-10147` `new AgentDagRunner({ turnHandler: streamSessionConversationTurn })`，节点执行在 `agent-dag-runner.ts:3231` 建隐藏子 Session 走 conversation provider，**完全不经过 runtime-worker**
- 路径 B：`app.ts:4871` RuntimeEngine + `node-scheduler`，走 Docker runtime-worker
- 两套 lease store、两套 human gate store、两套 recovery，只在 `workflow-run-projection.ts` 被投影成同一个 UI 类型

**失效场景**：同一 workspace 里一个 AgentDag 节点和一个 workflow run 节点同时写同一目录 → 两边各持自己的 lease、互相看不见对方的 fence → 并发写、change-set 互相覆盖。运维上也失效：读 agent-dag lease 排障的人看不到 worker-lease 的 `cleanup_failed`；两套 timeout compensation 对同一次挂起给出不同结论。

**[blocker] pause / resume / native human gate 只有 `local` harness 支持，而 `local` 是不调用任何模型的确定性模拟器**

- `harness/factory.ts:42-43` `controls: runtime === "local" ? ["resume","cancel"] : ["cancel"], native_human_gate: runtime === "local"`
- `harness/local.ts:47-60` `resolveDeterministicOutput` 直接返回 `nodeConfig.deterministic_output`，全程无模型调用

**失效场景**：用 codex / claude-sdk / kimi 跑长节点时点「暂停」→ worker 直接 rejected；点「人工介入」→ 没有挂起点，只能 cancel 后整节点重跑，已消耗 token 与已写 workspace 变更全部作废。**控制协议的核心能力从未在真实 provider 上端到端成立。**

**[blocker] worker→manager 是无缓冲 at-most-once 投递**

- `manager-client.ts:449-454` `private send(message) { if (this.socket?.readyState !== WebSocket.OPEN) { return; } ... }`——无出站队列，`scheduleReconnect`（:437-446）只重连不补发
- :234 `for (const event of result.events)` 说明 `worker.event` 全部在 job 跑完之后才批量发出
- manager 侧 `runtime-worker-hub.ts:628-643` 只校验身份，**不校验 evidence.sequence 连续性**

**失效场景**：harness 已完成、artifact 已 commit，此刻 WS 抖动 → 终态 `worker.completed` 永久丢失 → `sweepStaleWorkers`（:186，5s/30s）判 stale → 清 lease → node 判超时 redispatch → **同一份工作被执行两次**，而第二次会看到「自己还没做就已经存在」的产物。

**[high] WS 重连后 hub 侧身份状态不从持久 lease 恢复；且 `worker.event` 完全没有身份校验**

- `runtime-worker-hub.ts:503-511` `registerWorker` 硬编码 `activeJobId: null, activeJob: null`，不从 `getRuntimeWorkerRecord(...).active_job_id` 或 worker-lease-store 回填
- :629-643 evidence 路径有 `matchesEvidenceDispatchIdentity` 校验；:623-625 `worker.event` 路径**零校验**

**失效场景**：(a) job 执行中 WS 断一次重连 → 后续所有 evidence 被回 `evidence_identity_mismatch` 丢弃，Studio 执行证据出现**无声空洞**（无 sequence gap 检测）；human gate 的 resume `control_ack` 被拒 → gate 永远停在 suspended。(b) 任一持有自身 derive token 的 worker 可发 `worker.event` 声明**任意** run_id 的终态。

**[high] 重启不是「继续」，是杀光在飞容器 + 冻结身份重派**

- `node-provisioner.ts:1006-1019` reconcileWorkers 对每个 matched lease 一律 `cleanupLease(..., { force: true })`
- `docs/31:24-31` 明确 replay 语义是「frozen failed source Job identity」

**失效场景**：跑了 40 分钟的 codex 节点，control-plane 重启（升级/崩溃/OOM）→ 容器 force 删除 → 新 Job 从冻结 intent 重新开始。全部 token 浪费，且因 workspace 是共享 bind mount，重跑的 agent 会看到上一轮半成品并做出错误增量判断。

**[high] 并发容量、worker 连接、DAG 运行集合全是进程内内存态，三个 watchdog 在 file-json 上做无索引全量扫描**

- `node-provisioner.ts:317-318` `activeLeaseIds: Set` + `capacityQueue: Array`（`RUNTIME_WORKER_MAX_CONCURRENT` 默认 4，`config.ts:336-339`）——**每进程配额**
- `runtime-worker-hub.ts:138-141` connections/expectations/workerWaiters/ackWaiters 全为 Map
- `agent-dag-runner.ts:73` 模块级 `activeLeaseByDagId`

**失效场景**：(a) 任何多进程部署（哪怕蓝绿升级期间短暂共存）→ 容器数翻倍、超宿主配额；`data-directory-lease` 只是把这条路堵死而非解决。(b) 在实测 4 GB 的 `data/_storage` 上，1s/1s/5s 三个 watchdog 各自 `readdirSync` 全量目录，storage-backend 又是全同步 API → **事件循环被存储 I/O 周期性占满，SSE/WS 延迟抖动随数据量线性恶化**。

**[high] Docker sandbox 缺网络与文件系统边界**

- `node-provisioner.ts:616-644` docker run 参数只有 `--cap-drop ALL`、`--security-opt no-new-privileges:true`、`--init`、`--cpus/--memory/--pids-limit`；挂载为**可写** bind mount；**无 `--network` / `--read-only` / `--user`**
- :238-248 主动把 127.0.0.1 改写成 `host.docker.internal`，容器可回连宿主
- `harness/claude-agent-sdk.ts` 内部用 `bypassPermissions`

**失效场景**：节点里的 agent 拿到 bypassPermissions + 默认 bridge 网络 = 任意出网。prompt injection 后可外传 workspace 内容与 `host.docker.internal` 上的 control-plane API。`scoped-workspace.ts:52` 的 symlink 拒绝是**worker 进程内的自愿约束**，被 harness 里的 Bash 绕过后没有内核层兜底。

**[medium] harness 默认超时 120s / 8 轮**

- `harness/claude-agent-sdk.ts:82` `timeoutMs = Math.max(5_000, env.MY_MATE_AGENT_SDK_TIMEOUT_MS || 120_000)`；:111 `maxTurns: ... || 8`

任何需要 read-grep-edit-test 循环的真实编码节点会中途被 abort，无部分结果保留。**这个默认值暗示 worker 路径主要用 local 模拟器与短任务验证过，没有跑过真实长任务。**

**[medium] provider 事件解析失败是无异常、无计数器的静默退化**

- `harness/factory.ts:68-74` `try { JSON.parse(line) } catch { return; }`；:85-88 `recognizedEventCount() === 0` 时整体退回合成证据；:25 `["local","claude-sdk","glm"]` 中 glm **无条件宣布支持**

provider CLI 升级换 stdout 格式（codex/kimi 都在快速迭代）→ 所有 run 无声降级为合成证据 + usage unavailable，**功能不报错、成本统计全变 unavailable**，没有任何 telemetry 计数发生率。

#### 对标定位

| 对标 | 位置 | 理由 |
|---|---|---|
| Dify / Coze / Flowise / Langflow | **领先（数量级）** | 这四家执行层基本是「HTTP 请求内跑完一张图」，无 lease/fencing、无重启续跑、无 job 级证据模型、无风险路由 |
| n8n（queue mode） | 落后 | n8n 用 Redis Bull 跨进程队列，worker 可任意扩；本仓 capacity queue 在进程内，且 `data-directory-lease` 主动禁止第二进程共享数据目录。**单机上限 = 一台机器**。语义深度上反超（n8n 无 fencing token） |
| OpenHands runtime 容器 | 持平 | 生命周期治理本仓更好（label 对账 + orphan 清理），沙箱本身 OpenHands 更成熟（有网络策略） |
| Temporal 式持久执行 | **不可比** | Temporal 靠确定性重放 event history 保证 exactly-once；本仓恢复是「把进度摘要重新塞回 prompt」（`task-checkpoint-store.ts:589-599`）。对 LLM 这是唯一诚实的选择，但**不应称为持久执行** |
| Devin 云端 sandbox | 落后（代际差） | Devin sandbox 可快照、可 fork、可挂起恢复，任务按小时计；本仓默认 120s/8 轮、无快照、pause 对真实 provider 直接 rejected |
| Cursor Background Agents | 落后 | 本仓对应能力（AgentDagRunner 路径）连 runtime-worker 都不走，并发受单进程事件循环与同步存储 I/O 约束 |
| LangGraph（121 自选对标） | 持平 | 大致同层。但 121:175 用 ADR 宣布「唯一调度器」来对抗「引入第二调度器」的风险，而**代码里第二调度器自己就有**——这条对标结论应当被推翻 |

---

### 4.2 协议与领域模型 — 4/10

**核心判断**：领域模型有真本事，但没有预算约束。它同时拥有一套业界少见的、代码可执行的生命周期 DSL，和一片失控的类型平原。最致命的不是数量而是终态：**用户直接看到的对象在 `SESSION_LIFECYCLE` 里 `terminal: []`**。

#### 优势

- **`domain-lifecycle.ts` 是真正的生命周期 DSL 而非常量表**：`defineLifecycle` 在加载期校验 initial 是否声明、每个状态是否有 transitions、每个跳转目标与 recovery 目标是否在 values 内（:64-81），并把 active/waiting/successful/unsuccessful/terminal 五个语义集合与 5 态 UI 投影 `projectLifecycleStatus`（:127-136）绑成一处。**把 recovery 跳转显式建模、让 `failed→running` 只在 recovery 语境下合法，是 Devin/Cursor 级产品才需要处理的问题。** 真正难复制的不是这 300 行，是 7 套状态机的具体转移表（尤其 `AGENT_TASK_LIFECYCLE` 的 `completed→queued` recovery）。
- **`TaskActivityEvent` 把 7 类异构来源压成单一事件形状**（`types.ts:2955-2980`，workflow / dag_event / agent_run / gate / reviewer / checkpoint / workspace_change_set，带 `lifecycle_key` + `attempt_id` + `sequence` + `terminal`）。用 `attempt_id` 而非新节点（ADR-AH-05）意味着重试不污染时间线拓扑——**n8n 的 execution 重跑是新 execution，Langflow/Flowise 根本没有 attempt 概念**。
- **`legacy-compatibility-telemetry.ts` 真的实现了「零使用观察窗」**：30 天窗口 + cutover 后重新起算的独立计数器 + backup/restore 演练时间戳，三者同时满足才置 `observation_window_satisfied=true`（:172-175）。把「历史审计计数」和「cutover 后计数」拆成两个字段、只用后者当门，是被真实迁移事故教出来的设计。**绝大多数平台（含 n8n、Dify）的兼容代码只有 CHANGELOG 里的口头承诺。**
- **题面假设被推翻**：`orchestration-protocol.ts` 与 `runtime-protocol.ts` 职责没有重叠。前者只导出 10 函数 + 2 interface，全是计划期图编译/校验，零 wire message；后者 100% 是 worker 线协议。**这条边界（plan-time 图 vs run-time 线协议）划对了，是拆 `types.ts` 时唯一可以不动的接缝。**
- **Memory 子域是全仓唯一做到「手写类型 ↔ OpenAPI schema 结构等价」的部分**（`openapi:676-714` 的 allOf 组合 + `minLength/maxItems/additionalProperties:false` 等 TS 表达不出的约束）。这证明团队**有能力**做对——问题是这套纪律只覆盖了 55 个 `Memory*` 类型。**这把「做不到」降级为「优先级问题」，是本维度最重要的乐观信号。**

#### 问题

**[blocker] 用户可见的任务对象没有终态**

- `domain-lifecycle.ts:191-206` `SESSION_LIFECYCLE = defineLifecycle({ ... terminal: [], transitions: { completed: ["draft","planning","ready_to_run","running","waiting_human"], ... } })`——8 个状态两两互通的**完全图**
- `types.ts:577` `MissionListItem.status: SessionStatus`

**失效场景**：`isTerminalStatus(SESSION_LIFECYCLE, "completed")` **恒返回 false**。Studio 拿不到权威终态只能自己猜（`app.js:7939-7941`），而 SSE 关流靠这个判断（:7942-7950 `source.close()`）——已完成但 session 仍为 draft 且无 artifact 的任务会让 EventSource **永久挂住**；反之仍在跑但 `latest_run.status` 恰好是 completed 的任务会被**提前关流**。

**[blocker] 终态词表至少 3 套且互相翻译有损**

- `types.ts:2873` `WorkflowRunStatus = "queued"|"running"|"waiting_human"|"succeeded"|"failed"|"cancelled"`——用 `succeeded`
- `AgentDagStatus` 用 `completed`；provider `completion_contract` 用 `incomplete`
- `WorkflowRunStatus`/`WorkflowNodeStatus` **完全不在 `domain-lifecycle.ts` 治理范围内**；`workflow-run-projection.ts:56` `TERMINAL_RUN_STATUSES` 是硬编码而非 lifecycle 派生

**失效场景**：(1) 用户点 Pause 后 `paused` 被折叠成 `waiting_human`，面板显示「等待人工输入」并渲染 gate 提示，而**实际没有 gate 在等**——用户去找一个不存在的审批按钮。(2) 前端被迫写 `["completed","succeeded","success"].includes(runStatus)`（`app.js:20489`，其中 `"success"` 在后端任何词表里都不存在），新增终态别名静默漏判，质量卡片直接不渲染。

**[blocker] Studio 用 3 个 store 的启发式推断终态，逐字违反 `docs/121:211`**

- `app.js:7935-7941`：`sessionStatus`（store 1）+ `latest_run.status`（store 2）+ `artifacts/attachments.length > 0`（store 3）

**失效场景**：`sessionStatus === "draft" && hasReturnedArtifacts` 会把「还在 draft 但用户已上传一个附件」判成终态并立即 `source.close()`。**用户上传参考文档后 SSE 断开**，后续 orchestrator 回复不再流式到达，界面卡在最后一帧直到手动刷新。且逻辑双写，修一处漏一处。

**[high] 同一个「节点」有 6 种独立类型表示、「边」有 3 种，全部手写、无一派生**

- 节点：`types.ts:2025 WorkflowNode`(15字段) / `:4471 DagDefinitionNode`(25) / `:2675 AgentDagNode`(21) / `:3846 CompiledNodeRecord`(26) / `:4105 NodeRunRecord`(8) / `:3991 RuntimeGraphNode`(19)
- 边：`:2059` / `:4499` / `:2393`

**失效场景**：加一个字段（如 `max_tool_rounds`）要 6 处手工同步 + 3 个转换函数补映射。**漏一处不会编译失败**（目标字段可选或转换里 spread），只在运行时静默丢字段——典型症状是「Studio 里设了工具轮次上限，worker 侧没生效」。

**[high] `MissionListItem` 同时携带 4 份同一任务的表示**

- `types.ts:589-592` `mission_spec: MissionSpecSummary | mission_spec_contract: MissionSpecContract | mission_snapshot: MissionSnapshot | mission_view: MissionView`
- `MissionSpecSummary`（:183-194）的 10 个字段**逐字全部出现在** `MissionSpecContract`（:196-220）中——零新增信息

**失效场景**：任务列表每项重复下发 objective/constraints/requestedOutputs 至少 3 次，100 条列表 payload 至少 3 倍冗余。更糟的是**四份可以不一致**（`app.ts:12528` 从 missionProjection 取、:12568/:12943 从 session 取、:12811/:13388 直接置 null），前端消费也不统一（`app.js` 中 mission_snapshot 26 次 / mission_spec 17 次 / mission_view 7 次 / mission_spec_contract 仅 3 次）——**同一字段读到哪份取决于代码路径**。

**[high] OpenAPI 契约与主用户流倒置**

- 517 schema / 208 path，但 `MissionSpecContract`/`SessionRecord`/`AgentDagRecord`/`TaskActivityEvent`/`ExecutionContract` **一个都没有**
- `/api/sessions` 本身不在契约里（`app.ts:18670` 有实现）；session 家族实现 47 条、契约覆盖 27 条
- `services/control-plane/test/` 下**无任何 openapi 一致性测试**

被覆盖的是外围（scorecards / replay-plans / recovery-replays），未覆盖的是主循环（创建任务、发消息、plan/confirm/revise、dag-draft、stream、interventions、patches）。

**[high] 542 KB 生成物 + openapi-fetch 客户端 + 71 条手写别名，主消费者引用次数为 0**

- `grep -c shared-types apps/studio/src/app.js` → **0**；`app.js:5989-6014` 是裸 `fetch` + `JSON.parse`
- 71 条别名里有 **15 个与 `types.ts` 手写类型撞名**（MemoryRecord、MemorySettings、MissionUiPlan…）

生成链路的成本（10,441 行 yaml + 542 KB 生成物 + 每次 build 跑 openapi-typescript）**全额支付，收益为零**。

**[high] `types.ts` 是上帝模块**

- 4,893 行 / 132 KB / **381 个导出**，横跨 11 个子域（Memory* 55、Agent* 46、Dag* 36、Mission* 34、Session* 20…）
- **29 套 `*Status` 词表，只有 7 套被 `domain-lifecycle.ts` 治理**

**失效场景**：任何 store/route 模块 import 都拉入全部 381 个类型，tsc 增量编译无法按子域隔离。**docs/122 的 app.ts/app.js 拆分（RS-P1-04/05）无法真正解耦**，因为拆出的模块仍共用一个 types.ts，模块数从 27 涨到 200 而耦合度不变——docs/122:570 还显式写「不修改 DAG lifecycle 或持久化模型」，**把概念收敛排除在治理范围外**。未治理的 22 套词表直接后果见 `app.js:19854`：把非终态（waiting_human/blocked）和 provider 契约态（incomplete）当「历史终态」冻结卡片。

**[medium] ADR-AH-08 覆盖率约 5/179**

- `legacy-compatibility-telemetry.ts:12-17` 只有 5 类；staged 27 个 .ts 中 `fallback` 合计 **225**、`legacy` 合计 **179**、`deprecated` **0**
- `removal_version` / `sunset` / `remove_after` 全仓不存在；那个可计算的门**没有任何代码分支消费**

`LEGACY_TOOL_ALIASES` 这类无 telemetry 的映射会无限期存活：`read` 与 `workspace_read_text` 两套工具名同时合法，永远无法统计谁还在用旧名，也无法安全删除。

**[medium] `DagProposalRecord` 同时持有同一张图的两种表示**

- `types.ts:4531-4562` `dag_draft: Record<string, unknown>` + `dag_definition: DagDefinition | null`；`compileDagProposalToAgentDag` 再生成第三份

若存量 proposal 的 draft 与 definition 已漂移（用户改过 assignments 但只回写了 draft），**编译用 definition、UI 渲染 draft** → 确认执行后跑出的拓扑与确认前看到的不一致，且不报错。

#### 对标定位

落后 n8n（2 个一级概念 vs 约 20 个对象族、≥35 个具名类型）、落后 LangGraph（state+checkpoint+graph 三原语覆盖了本仓 5 个对象）、落后 Dify（封闭节点枚举 + 前后端共用一份 JSON schema vs 6 份手写节点表示）、落后 Linear Agents（Issue + AgentActivity 两概念且 Issue 有唯一终态）。**领先 Coze/Flowise/Langflow**——这三家没有可执行的生命周期模型、没有转移合法性校验、没有 attempt 概念、没有跨来源统一活动事件。

---

### 4.3 工程质量与可维护性 — 5/10

**核心判断**：代码本身的质量明显高于守护它的流程。

#### 优势

- **类型纪律是真实的，且在无 linter 的情况下达成**：全量 staged TS 中 `as any` = 0、`@ts-ignore` = 0、`@ts-expect-error` = 0、`: any` = 0；24,728 行的 app.ts 里只有 12 处 `as unknown as`，**TODO/FIXME/HACK/XXX 各 = 0**。
- **分层纪律存在，即使文件没拆**：`app.ts` 全文零 `fs.writeFileSync/mkdirSync/renameSync/rmSync/unlinkSync`，持久化全部下沉到 store；只有 6 处 `process.env`。**这是真实的可拆分性资产**——app.ts 是「路由+编排」单体而非「什么都干」单体，拆分不需要先做 I/O 解耦。
- **`runtime-worker` 是反例证明团队具备分解能力**：`src/` 最大文件 13.7 KB，`harness/` 7 文件全 <9 KB 且有 factory.ts，`provider-adapters/` 4 文件全 <7.4 KB 且有 base-session.ts。**这改变了缺陷的性质判断：两个单体是最老入口文件的历史沉积，不是能力天花板。**
- **`run-all.mjs` 是有工程思考的测试编排**：进程级隔离并写明理由（「Tests mutate process-wide MY_MATE_DATA_DIR through resetTestRoot()」）、有界并发（8，win32 降 4）、含 wall-clock 断言的文件串行重跑。**注释解释「为什么」而非「是什么」这一习惯全仓一致。**
- **live provider 隔离做对了**：真实调用只在 `workflow_dispatch/workflow_call` 触发（`live-provider-acceptance.yml:3-7`），8 个 provider key 全为 optional secrets，PR 上不可能烧额度。
- **发布门禁本身是完整的**：SBOM、镜像扫描、provenance attestation、拒绝 `latest`/mutable tag。**这是唯一一处 my-mate 的机械门禁强于对标的地方——讽刺的是它守的是 tag，而不是每一个 PR。**

#### 问题

**[blocker] 整仓库零 lint、零 formatter、零 pre-commit、零 coverage**

- 5 个 staged package.json 中 eslint/prettier/biome/oxlint/dprint/husky/lint-staged/pre-commit **全部零命中**
- 全仓 `.json`/`.yml`/`.mjs` 里 `coverage` **零命中**；各包 `check` 全部只是 `tsc -p tsconfig.json --noEmit`

**失效场景**：贡献者从 2 人扩到 10 人的那一天全部现有纪律失效。同时 165 个测试文件的实际覆盖率无人知晓——**app.ts 那 11,746 行闭包块里哪些分支从未被执行，现在无法回答**，因此「拆分不会退化」无法验证，拆分本身变成盲改。

**[blocker] 没有任何 workflow 跑过 `npm test` 或 `npm run check`**

- `ci.yml:43-44` 全文只有一条命令 `npm run verification`（`scripts/run-verification.mjs` 未 staged，内容无法核实 [推测]）
- `grep -nE "npm (run )?(test|check)" .github/workflows/*.yml` 仅命中 `runtime-worker-release.yml:53`，而该 workflow 只在 `workflow_dispatch` 与 `push: tags: v*` 触发

**可证实的是**：PR 不跑 `npm run check`（8 个包的 tsc --noEmit），也不跑 `npm run check:node`。

**[high] `createApp` 是一个 20,708 行的单函数**

- `app.ts:4021` `export function createApp(options?: {` → 文件结尾 :24728 `}`
- 路由 handler 中位数只有 **15 行**（p90=60）；真正的重量在 **4866-16610 这 11,746 行非路由块**，内含 **186 个闭包内领域函数**（`build*`=43、`get*`=18、`resolve*`=13）
- 连零闭包捕获的 XLSX 序列化原语都在里面：`app.ts:6441-6450 function spreadsheetColumnName(index: number)`

**失效场景**：186 个领域函数被闭包锁死，**一个都无法单测**。想测 Excel 列名进位（Z→AA→ZZ→AAA）或 XML 转义这类经典易错逻辑，必须先 `createApp()`——而 createApp 开头就执行 `migrateLegacyWorkspaceRecords()` / `migrateLegacyConversationArtifacts()` / `recoverInterruptedRuntimeWorkspaceChangeSetApplies()` / `auditAllPersistedWorkflowLifecycles()`（:4051-4055），即每个测试都跑一遍磁盘迁移。

**[high] `docs/122:214` 把 RS-P1-04 标为 Done，同一文档 :506 自认未达成**

- :214 逐字「| RS-P1-04 | P1 | **Done** | … | app.ts 只组装依赖 …」
- :53 逐字「| Done | 代码、测试、用户结果和文档证据全部完成 |」
- :506 逐字「- Risks：…`app.ts` 仍包含 Workflow Run、AgentDag lifecycle 和 mutation route」

**后果比代码缺陷更重**：任何依赖 docs/122 看板做排期或做「已完成」判断的人（新成员、下一个 agent session、投资方 DD）都会得到错误的完成度。**看板既无生成机制也无校验机制，Done 全靠自报。**

**[high] Express 4 运行时配 Express 5 类型定义，Node 22 运行时配 Node 24 类型定义**

- `services/control-plane/package.json`：`"express": "^4.21.2"` + `"@types/express": "^5.0.3"` + `"@types/node": "^24.0.1"`；根 `engines: { node: ">=22.12.0 <23" }`
- api-gateway 同构

**失效场景**：app.ts 里 270 个 `(req: Request, res: Response)` 标注是按 Express 5 语义校验的，运行的是 Express 4——`req.query` 类型、router 类型、handler 签名在两版间有实质差异，**tsc 通过不代表运行时正确**。`@types/node ^24` 则让 tsc 接受 Node 24 独有 API，在 pin 到 22.12 的运行时上直接 throw。**这两类错误恰好是 typecheck-only 门禁（唯一存在的门禁）最看不见的一类。**

**[high] CI 只有单一 ubuntu-latest，而这是个出 Windows 包的 Desktop-first 产品**

- `ci.yml:15 runs-on: ubuntu-latest` 无 matrix；根 package.json `desktop:dist` → `dist:win`
- docs/19 + docs/14 里 **113 处 `/C:/project/my-mate` 路径**证明主开发环境就是 Windows
- Node 版本三 workflow 不一致：ci.yml pin `22.12.0`，另两个用浮动 `22`
- 根 package.json **无 workspaces**，8 个独立 npm root 靠 shell 串联

**目标平台在 CI 中零覆盖**：路径分隔符、文件锁、`node --experimental-sqlite` 的 Windows 行为、Electron 打包全部只在开发者本机验证。

**[high] `apps/studio` 完全没有 test script**

- `apps/studio/package.json` 无 `test` 键；根 `npm test` 明确不含 studio 和 desktop
- 4 个 `visual:*` 回归脚本**无任何 workflow 引用**

1.31 MB / 25,960 行 / 633 顶层函数的前端主体，唯一自动化验证是未 staged 的 check.mjs。**RS-P1-05 正在做的拆分没有回归网托底。**

**[high] 测试编排有三个具体缺陷**

- `--test-force-exit` **恰好掩盖这个系统最易出的一类 bug**——泄漏的 SSE heartbeat interval（`app.ts:9438/20278/20311/20375`）、未关的 WS、未释放的 lease timer
- 8 路并发 `stdio: "inherit"` 且 runner **从不打印失败文件名**（只维护一个 boolean `failed`）→ 165 文件规模下定位一次失败要人工翻全量交错日志
- wall-clock 断言留在单测套件里 → CI runner 抖动直接产生 flake

**[medium] 描述与实现脉络性脱节**

- **113 处 `/C:/project/my-mate/…` 死链**，docs/103 §2.1 指给新成员的阅读链路里就有
- docs/19 是 **342 个 `[x]` 对 4 个 `[ ]`** 的 106 KB 归档却自称看板；真实看板已搬到 docs/122，查任务状态要读两份且可能冲突
- OpenAPI 242 操作**仅 116 个 operationId** → codegen 退化为路径推导命名，重命名路径即破坏下游

---

### 4.4 产品形态与交互 — 4/10

**核心判断**：执行层的收口是真的，产品层的收口是假的。

#### 优势

- **执行入口真正收口到单一路径**：`app.ts:23109-23114` 返回 410 `direct_legacy_run_creation_retired`，message 明确 `required_path: "MissionSpec -> OrchestrationDecision -> DagProposal -> AgentDag"`。**这比 n8n/Dify 的 canvas 可脱离对话直接 run 硬得多**——换来审计与恢复一致性，代价是失去「点模板即跑」的上手路径。
- **Task Activity 后端投影确实生产人话摘要**：`workflow-run-projection.ts:293-311` 产出 `summary: "Workflow was created from the confirmed proposal."` 及 `lifecycle_phase / terminal / detail_available`。相对 n8n/Langflow 的「节点状态图标 + 原始 JSON」是更成熟的语义层——但**只是投影函数存在，前端并未独占消费，壁垒尚未兑现**。
- **execution route 有显式锁定语义**：`app.ts:19464-19469` 409 `execution_route_locked` +「Revise the plan instead」。n8n/Dify 允许运行中改图导致语义漂移，本仓禁止。属真实差异化，**但是后端不变量，试用 15 分钟内用户感知不到**。
- 前端已抽出 42 个纯逻辑模块，且存在内部枚举 → UI 文案的翻译层函数（`taskExecutionRouteLabel` 等）——意图正确，但 app.js 仍 25,960 行，说明只抽了纯函数、渲染层未拆。

#### 问题

**[blocker] Expo mobile 整体建在生产环境不再写入的遗留 Run 模型上**

- `app.ts:5123-5128 buildMobileRunDetail` → `getRun(runId)` + `getRunPlan(runId)`；:4957 `buildMobileHomeResponse` → `listRuns()`；:5025 `buildMobileInboxItems` → `listApprovals("pending")`
- `app.ts:16237-16241` 自己写明生产环境不创建 Run
- 三个 `buildMobile*` 函数**无一调用 `listAgentDagGates`**（该函数仅出现在 :4396/9585/9645/13155，全在 Studio 路径）

**失效场景**：Desktop 发起任务 → AgentDag 触发 Human Gate → 写入 `AgentDagGateRecord` → 打开手机 App：home 显示 `total_runs=0`、inbox 为空、无法审批。**手机端唯一真实价值在生产链路上不可达。**

**[blocker] 移动端与 Studio 的 inbox 数据源不一致**

- Studio `/api/approvals`（:23977-23981）= `listApprovals("pending")` + `pendingConversationApprovals()`
- mobile（:5025）**仅前者**
- `pendingConversationApprovals`（:1412-1430）覆盖「Public network access」「Presentation generation」「Document generation」「Spreadsheet…」等

**失效场景**：Direct 路径（声称的主路径）执行 `workspace_run_command` 且 network=public 时产生 pending_approval → **Studio 能审、手机看不到**。且 :1418 该记录 run_id 为 `"session:" + session_id` 合成 ID，即使被纳入也会在 `buildMobileRunDetail` 的 `getRun()` 处返回 null 被**静默丢弃**（:5027-5029）。

**[high] docs/121 承诺的「后端唯一 Activity 投影」未兑现，原因是后端契约缺字段**

- `task-activity-view.js:148-150` 前端自算 `runningCount` / `waitingCount` / `failedCount`
- `types.ts:2915-2920` `WorkflowRunSummary.progress` 只有 `completed / failed / skipped / total`——**根本没有 running / waiting 可消费**

**失效场景**：(1) 前端 `failedCount` 把 `cancelled` 计入 failed、后端 `progress.failed` 不含 → **取消一个节点后同屏 Progress（后端）与 Failed（前端）互相矛盾**。(2) `workflow-run-projection.ts:231/257-258` `nodeLimit = Math.min(200, input.nodeLimit || 50)` 截断后，前端在截断集上算比例。

**[high] 前端对每个步骤标签做五层 fallback 推导**

- `task-activity-view.js:161` `delegation?.latest_summary || gate?.prompt || task?.objective || node.objective || taskStatusLabel(...)`

**失效场景**：同一节点在不同加载时序下显示不同文案——detail 未加载时退到 `gate.prompt`（一句审批问句），加载后变成 `latest_summary`，**用户看到「步骤描述自己变了」**。docs/98 §4.4 已记录此现象，至今未收口。

**[high] 内部编排枚举直接以原文渲染进 UI**

- `app.js:20173` `activeProposal.orchestration_decision?.mode` 为真时渲染 `mode + " plan"`；:20175 并列展示 `Decision` / `Proposal ID` / `Compiled DAG`
- `types.ts:4324` `OrchestrationDecisionMode = "direct" | "template" | "dynamic" | "manual"`

**用户在 Proposal 卡片上读到「dynamic plan」或「manual plan」**——两个 docs/121 明确定义为内部策略的词。

**[high] 用户选择 `direct` 会撞上死胡同，且错误文案要求理解六个内部概念**

- `app.ts:7713-7716`「This Task is locked to Main Agent only, but the request requires multi-Agent collaboration or a durable workflow (checkpoints, recovery, or independent review). Switch the execution strategy to Auto and retry…」

用户按 docs/98 §1.1 引导选了 direct（避免复杂度），提出需要评审的需求 → 任务置为 `waiting_human` 死锁 → 恢复方式是**让用户自己回去改设置**。既惩罚了用户的显式选择，又要求用户理解 Main Agent only / multi-Agent collaboration / durable workflow / checkpoints / execution strategy / Auto 六个内部词。

**[high] 三套并存的执行分类法，且塌缩逻辑自相矛盾**

- 用户面 `types.ts:2201 auto|direct|template`；内部 `:4356 ExecutionShape = direct|delegated|durable_dag`；遗留 `:4324 direct|template|dynamic|manual`
- `app.ts:8446-8447` 把 template/dynamic/manual 全映射成 `durable_dag`（**`delegated` 不可达**）；紧接 :8451 又把 delegated 与 durable_dag 塌缩为同一个 `orchestration`

**[high] 全能 Studio：13 个导航目的地、1,322 个 CSS 顶层类**

- `app.js:1300-1325` `DESKTOP_NAV_ITEMS` = orchestrator / scheduled / inbox / library / missions / sessions / dashboard / memory / agents / templates / registry / settings / operations

Studio 同时是 **7 个产品**：Conversation 工作台、DAG 编排器、Agent 编辑器、治理台、观测台、Memory 中心、Workspace review。docs/98 §6 P2 早在 2026-08-05 就要求拆分。

**[high] 没有模板市场**

- `app.ts:16890-16938` 叫 marketplace 的接口（`/api/skill-host/marketplace/scan|install`）**只接受 `source_path`**，强制 realpath 校验，**无任何网络抓取或检索端点**
- 10 个 `/api/templates/*` 路由里**没有任何 share / export / import**
- 反观 Memory 有完整的 `/api/memories/export`（:17215）、`/import`（:17227）、`/api/memory-shares` + `/revoke` + `/suggest`（:17394-17416）

**空态引导是手搓一张图**（docs/97 §7.1）。对比 n8n 数千社区模板、Dify/Coze 一键复制，**首次使用时间成本高一个数量级**。且能力存在却用在了个人资产（Memory）而非可复用资产（Template）——**优先级倒置**。

**[medium] 有多人授权但无多人交互**

- `app.ts:17005-17014` 存在 `/api/workspaces/:id/members` + RBAC；但全 `src` 无 `presence` / `collaborat` / `multiplayer` 命中
- `app.ts:24310-24314` `desktop_attestation_required`——关键动作绑定本机 Desktop

成员 B 收到审批请求，若手上无绑定的 Desktop 则返回 409，无法在浏览器或手机完成审批。**团队协作在授权层成立、在交互层不成立。**

#### 对标定位

| 对标 | 位置 | 理由 |
|---|---|---|
| n8n / Flowise / Langflow | 落后 | 上手曲线差一个数量级。唯一领先项是运行时一致性（`execution_route_locked`） |
| Dify / Coze | 落后 | Dify 心智是「一个 app 一个页面」，本仓是 13 个导航 + 1,322 CSS 类塞进 25,960 行单文件；Dify 发布即得 URL，本仓无 share/public 端点且关键动作绑定本机 |
| Devin / OpenHands | **持平** | 同为自建工作台路线，且本仓治理面更深。但共担同一风险：必须靠自己的界面赢得日常停留；本仓额外背 Desktop-only 约束，分发面比 OpenHands 容器化 Web 更窄 |
| Linear Agents / Cursor Background Agents | 落后（路线相反） | 它们把 agent 塞进用户已经每天打开的 issue tracker 与编辑器，**获客成本接近零**。本仓要求用户接受一个全新的 13 面板 Desktop 应用作为日常主界面。其对冲本应是 mobile companion，**但该面在生产上不可用，对冲失效** |
| Claude Agent Platform | 落后 | 托管方 approval 走云端推送、任意设备可审；本仓 approval **分裂为三条不一致链路**（Studio / mobile / desktop attestation），同一语义三种可用性 |
| LangGraph / OpenAI Agents SDK | **不可比** | 它们不提供产品形态。**docs/121 把它们列为对手在此维度是错位比较**——那类项目分发靠 pip install，本仓的成本中心是 Studio 界面本身 |

---

## 5. 阶段性战略判断

### 5.1 真实壁垒 vs 伪壁垒

**真实壁垒（对标产品短期难以复制）**

1. **按风险选执行域**（`runtime-protocol.ts:137-141`）——可变项目工具强制进 Docker 并持久化 reasons。Dify/Coze/n8n 完全没有这个思路。
2. **把「我不知道」编码进数据模型**（`synthetic:true` / `availability:"unavailable"` / cost 为 null）。这不是技术难度，是**判断力**，而判断力最难抄。
3. **`TaskActivityEvent` 的 attempt 语义**——重试不增加时间线拓扑。n8n 重跑是新 execution，Flowise/Langflow 无 attempt 概念。
4. **可计算的兼容退出门**（`legacy-compatibility-telemetry.ts:172-175`）——虽然覆盖率只有 5/179，但机制本身是被真实迁移事故教出来的。
5. **7 套状态机的具体转移表**（尤其 recovery 跳转）——DSL 本身 300 行可复制，转移表是踩坑积累。

**伪壁垒（自认是壁垒但其实不是）**

1. **「唯一 Native Runtime」**——ADR-AH-01 不成立，代码里有两套调度器。这不是壁垒，是待还的债。
2. **「持久 DAG + 恢复」**——恢复语义是「把摘要重新塞回 prompt」，不是重放。对 LLM 这是诚实的选择，但不应放在与 Temporal 同一句话里比较。
3. **「Human Gate + Reviewer」**——只有不调用模型的 `local` 模拟器支持 pause / native gate。**能力在协议里，不在真实链路里。**
4. **「治理 + 审计哈希链」**——机制确实存在且罕见（这条待第 7 维度评审确认深度），但**没有用户**时治理不是壁垒，是成本。

### 5.2 已发现的 ADR/代码不符（3 条）

| ADR | 声称 | 代码实证 |
|---|---|---|
| ADR-AH-01（121:175） | AgentDagRunner 是唯一调度器 | `app.ts:10146` 与 `app.ts:4871` 是两套完整、互不相交的调度器 + 两套 lease store + 两套 gate store |
| 121:211「明确不做」 | 不让前端根据多个 Store 推断真实终态 | `app.js:7935-7941` 正在用 3 个 store 推断，且**根因是后端 `SESSION_LIFECYCLE.terminal = []` 使其没有权威终态可给** |
| ADR-AH-08（121:189） | 每条兼容面必须有 telemetry + 删除版本 | 179 处 legacy 中仅 5 处接入 telemetry；`removal_version`/`sunset`/`remove_after` 全仓不存在；`deprecated` 出现 0 次 |

另有一条**看板失真**：docs/122:214 的 RS-P1-04 标为 Done，其完成标准与同文档 :506 的自述风险直接矛盾。

### 5.3 结构性劣势（不是 bug，是定位带来的）

- **单机上限 = 一台机器**：`data-directory-lease` 主动禁止第二进程共享数据目录（docs/99:139 自认）。这是 Desktop-first 的必然代价，但意味着**任何多租户/云托管路线都需要重写调度与存储层**，不是加个 Redis 就行。
- **自建 Studio 逆势**：Linear Agents / Cursor Background Agents 的策略是「零新界面、寄生在已有工作流里」，获客成本接近零。my-mate 要求用户接受一个全新的 13 面板 Desktop 应用。这条路 Devin/OpenHands 也在走，但它们有资金买用户注意力。
- **生态实际为零**：`plugins/` 下只有 5 个内建插件，没有模板市场。对比 n8n 的节点生态、Dify 的插件市场，这个差距**不是工程能补的，是分发问题**（此项待第 6 维度评审给出量化）。

---

## 6. 行动清单（阶段一）

### P0

| # | 行动 | 工作量 | 理由 |
|---|---|---|---|
| 1 | **给 `SESSION_LIFECYCLE` 补真实终态**：`domain-lifecycle.ts:191` 把 `terminal` 设为 `["completed","failed","cancelled"]`，把三者的 transitions 收成只允许经 `recoveryTransitions` 回 `running`；让 `MissionListItem` 停止复用 `SessionStatus` | S（约 10 行 + 前端删两段 12 行） | **单点根因**：SSE 挂死、提前关流、卡片误冻结、前端三 store 推断全部由此而来 |
| 2 | **给 ci.yml 加独立 gate job**：`npm run check` + `npm test`；把 express/@types/express 对齐同一主版本、@types/node 降到 ^22；三个 workflow 的 node-version 统一 pin 到 22.12.0 | S（ci.yml 约 10 行 + 3 个 package.json） | 修「唯一存在的门禁被自己的依赖错配掏空，而且根本没被 PR 触发」 |
| 3 | **给 `manager-client.ts` 加出站持久缓冲 + ack 重发**：`send()` 在 socket 非 OPEN 时写本地 spool（按 job_id 分片），重连注册后按 sequence 重放；manager 侧靠已有 `idempotency_key` 去重；hub 侧加 evidence.sequence 连续性检测 | M（spool < 200 行，gap 检测约 30 行） | **当前最高性价比的正确性修复**：把 at-most-once 改成 at-least-once，消除「同一份工作执行两次」 |
| 4 | **修 WS 重连后的身份状态**：`registerWorker` 从 runtime-worker-store 的 `active_job_id` + worker-lease-store 回填 `connection.activeJob`；给 `worker.event` 加上与 evidence 同等的身份校验 | S（约 20 行 + 一处等价校验） | 现状下任何持 token 的 worker 可**伪造他人 run 的终态** |
| 5 | **把「两套调度器」写进架构文档并定归并方向**，再谈任何 runtime 优化 | L（归并是 L，先「写清楚 + 加互斥断言」是 M） | 在此之前所有 runtime 优化都在给分叉加固 |
| 6 | **统一终态词表**：把 `WorkflowRunStatus`/`WorkflowNodeStatus` 纳入 `domain-lifecycle.ts`，`succeeded` 改回 `completed`，让 `TERMINAL_RUN_STATUSES` 从 `lifecycle.terminal` 派生 | M（波及 openapi + studio 66 处） | 消除「Pause 后显示等待人工输入但没有 gate」这类语义漂移 |
| 7 | **对 mobile 做二选一决断，不维持中间态**：A = 删除 apps/mobile 与 5 条 `/api/mobile` 路由 + 3 个 `buildMobile*`（约 250 行）；B = 把 inbox 重写为消费 `listAgentDagGates` + `pendingConversationApprovals`，detail 迁到 workflow-run 模型 | S / M | 现状是**声称有、生产上没有**，比没有更糟 |
| 8 | **把 running / waiting 补进 `WorkflowRunSummary.progress`**，统一 failed 是否含 cancelled，然后删掉 `task-activity-view.js:145-150` 四个前端计数与 :161 五层 fallback | S / M | 这是 docs/121 §2-5 与 docs/122 RS-P0-04（**已标 Done**）的实际验收条件 |
| 9 | **消除 direct 路线死锁**（`app.ts:7713`）：改为自动升级 + 一句人话说明，或在路线选择时就用能力检测禁用 direct；删除文案里四个内部词 | S | 不能让用户的显式选择产生需要用户自己修的死锁 |
| 10 | **加 OpenAPI 契约一致性测试**并在 CI 失败：枚举 app.ts 直接注册的 268 条 + 12 处 `register*Routes` 与 openapi 的 208 条双向 diff | S（测试本身） | 补齐路径是 L，但**先上测试让漂移可见**是半天的事 |
| 11 | **开 coverage 采集但先不设阈值**：`run-all.mjs` baseArgs 加 `--experimental-test-coverage`；给 `runFiles` 补失败文件名收集 | S（约 15 行） | 目的不是考核，是回答「app.ts 那 11,746 行里哪些分支从未执行」——**这是后续拆分能否声称「无行为变更」的唯一依据** |
| 12 | **引入最小 lint 门禁 + lint-staged pre-commit**：禁 any/ts-ignore、`max-lines-per-function`、`no-floating-promises`、import 边界规则（禁止新代码从 app.ts 导出），以 baseline 模式只对新增/改动文件生效 | M（工具是 S，成本在建 baseline 豁免） | 机械化 docs/122:77 那条至今无人执行的「新模块优先写入独立文件」 |

### P1

| # | 行动 | 工作量 |
|---|---|---|
| 13 | 给 Docker worker 加内核层边界：受控 bridge + 出网 allowlist（或 `--network none` 高隔离档）、rootfs `--read-only` + tmpfs /tmp、`host.docker.internal` 回连收窄为只允许 manager WS 端口 | M |
| 14 | pause / human-gate：要么在 claude-agent-sdk（有 interrupt 语义）上真实实现，要么在 API/Studio 上按 `harness_capabilities` 真正禁掉按钮 | S（止损）/ L（实现） |
| 15 | 把 harness 事件解析退化变成可观测事件：`recognizedEventCount()===0` 时 emit degraded 证据并计数；`getSupportedHarnesses` 里无条件的 `"glm"` 改成凭据/base_url 探测 | S |
| 16 | 消灭 mission 的四重表示：删 `MissionSpecSummary`、移除 `MissionListItem.mission_spec`，把 `mission_view` 与状态标签下沉到 Studio | M |
| 17 | 6 份节点表示收敛：选 `DagDefinitionNode` 为唯一权威，`AgentDagNode` 改为派生，`RuntimeGraphNode`/`WorkflowNodeSummary` 标为纯 UI 投影并从权威类型 `Pick` | L |
| 18 | 三套执行分类法收敛为一套：保留用户面 `auto\|direct\|template`，把 `OrchestrationDecisionMode` 标 deprecated 且禁止进入任何响应体；清理 `app.ts:8446-8451` 两处自相矛盾的手写塌缩 | M |
| 19 | 按「零闭包捕获」优先级切三批纯函数出 app.ts，每批独立 PR + 独立单测：①电子表格/XML 原语（:6425-6490）②请求体 type guard（:3154-3779 约 25 个 `is*Body`）③其余无捕获 builder | M（预计减 1,500+ 行） |
| 20 | 把 studio 纳入自动化：加 `test`（先跑已抽出的 42 个 model 模块）、加入根 `npm test`、让 `visual:matrix` 至少在 push main 上跑一次；给 `server.mjs:186-188` 补 Cache-Control/ETag | S / M |
| 21 | 扩容 `LegacyCompatibilityKind` 至少纳入 `upgradeLegacyDagProposal`、`LEGACY_TOOL_ALIASES` 每个别名、`getRunRouteOrLegacy`；给记录加 `removal_target_version` | M |

### P2

| # | 行动 |
|---|---|
| 22 | 给 Workflow Template 补 export / import / derive-from-shared 三个端点（直接复用已有 memory-shares 模型），并内置 5-8 个可直接 derive 的 published template 解空态 |
| 23 | 按真实 surface 边界拆 `app.js` / `styles.css`：优先切出 memory（111 类）、dashboard（86）、registry+provider+mcp+skill（104）、mission+sessions legacy（100，可考虑直接下线） |
| 24 | 修文档脉络：docs/122:214 的 RS-P1-04 退回 In progress；113 处 `/C:/project/my-mate/…` 改为相对链接；docs/19 显式改名为 archive 并指向 docs/122；加 CI 脚本校验 docs 链接可解析 + OpenAPI 每个 operation 必须有 operationId |

---

## 7. 覆盖边界（必读）

**本文的结论受以下限制，引用时请一并引用：**

1. **只暂存了仓库子集**（106 个文件 / 5.4 MB）。未暂存的重要文件包括：`conversation-provider.ts`（204 KB）、`conversation-tools.ts`（162 KB）、`scripts/run-verification.mjs`、`apps/desktop/*`、`apps/cli/*`、`services/control-plane/src/routes/*`、`schemas/*`、`plugins/*` 的实现。**凡结论依据是「文件不存在」的，大概率是暂存缺失而非真的缺失**，已在正文中尽量标注。
2. **`scripts/run-verification.mjs` 未 staged**，因此「CI 到底跑了什么」这一条只能确证「PR 不跑 `npm run check`」，不能确证「PR 完全不跑测试」。相关判断标为 [推测]。
3. **本阶段尚未完成的 4 个维度**（存储与数据层、扩展性与生态、可观测·评测·治理、安全沙盒·性能成本）与 **2 组竞品调研**（n8n/Dify/Coze/Flowise/Langflow ｜ Devin/Cursor/OpenHands/Linear/Claude Agent Platform）**仍在跑**。因此本文中所有竞品对比均来自评审 Agent 的既有知识，**未经 2026-08 官方来源复核**，请按 medium confidence 对待。
4. **对抗性校验阶段尚未运行**。第一版报告的设计是让 2 个独立 Agent 反驳上述全部结论并推翻证据不足者。本文是**未经该轮过滤的版本**。
5. 代码基线为 **2026-08-21**，行号可能已随后续提交漂移。

---

*本文由多 Agent 评审流程生成，所有 `文件:行号` 引用均来自实际 grep/读取，非模型记忆。*
