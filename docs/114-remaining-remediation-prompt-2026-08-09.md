# 剩余修复任务 Prompt(交付给 ChatGPT)

生成日期:2026-08-09
基线:工作区状态(HEAD = `dd8d1b8`,改动未提交)
前置:第一轮修复已完成并验证通过的条目**不在本清单内**,不要重复处理。

---

## 复制以下内容给 ChatGPT

---

你在一个 Node.js 22 / TypeScript 的 monorepo `my-mate` 上工作(AI agent 编排产品,control-plane + Electron 桌面 + vanilla JS Studio 前端)。上一轮代码评审的高危项已修复一部分,以下是**剩余未修复**的条目。请按批次顺序处理。

### 必读约束

1. **行号会漂移。** 工作区有 2.5 万行未提交改动。定位一律用**锚点符号名**(函数名 / 常量名)grep,不要直接跳行号。凡行号与符号不匹配,以符号为准。

2. **有 3 条必须先写失败测试再改**:`DAG-2`、`LT-1`、`LT-11`。这三条是从代码控制流推导出来的,未实际复现。跳过复现步骤的典型结果是:修了一个不存在的问题,同时破坏了一个存在的行为。

3. **不要顺手重构。** 下面「禁止改动区」列出的实现比多数生产项目更细致,极易被当成冗余清理掉。误删任何一条,都是用一个真实缺陷换掉一个已解决的难题。

4. **每批完成后必须跑**:
   ```
   npm --prefix services/control-plane run check      # typecheck
   npm --prefix services/control-plane test           # 105 个测试文件,基线全绿
   npm --prefix apps/studio run check                 # 含 37 个测试文件
   npm --prefix apps/desktop run check                # 70 个测试
   ```
   基线是**全绿**。任何新增失败都必须在提交前解决,不要标记为「已知问题」。

5. **不要修改 `docs/` 下的验收数字或证据文件**,除非条目明确要求。

---

## 批次 A — 并发写坏持久状态(最高优先)

这两条的共同点:能造成**不可逆**的数据损坏。

### A1 · `DAG-2` · 无 fence 写入可永久锁死 DAG 记录

**文件**:`services/control-plane/src/agent-orchestration-store.ts`(主),`agent-dag-state-edit-store.ts`,`orchestration-protocol.ts`

**现状**:`saveAgentDag(dag, options)` 的 fencing 是 **opt-in** 的 —— 只在调用方传 `options.fence` 时才校验:

```ts
if (options.fence) {
  const validFence = assertAgentDagLeaseFence({ ... });
  if (!validFence) throw ... { code: "agent_dag_lease_fenced" };
  ...
} else if (previousRaw?.lease_fencing_token) {
  normalized.lease_fencing_token = previousRaw.lease_fencing_token;
}
```

只有 runner 传 fence(`agent-dag-runner.ts` 的 `saveDag` 私有方法,约 `:1586`)。**其余 10 个调用点全部不传**:

```
agent-dag-state-edit-store.ts   saveAgentDag(dag, { recovery: true })          ← applyAgentDagStateEdit
agent-dag-state-edit-store.ts   saveAgentDag(fork, { recovery: true, fork: true }) ← forkAgentDag
agent-orchestration-store.ts    saveAgentDag(dag)                              ← addAgentDagTask 附近
agent-orchestration-store.ts    saveAgentDag(input.dag, { recovery: ... })
agent-orchestration-store.ts    saveAgentDag(dag, { recovery: true })          ← cancelAgentDagInternal
agent-orchestration-store.ts    saveAgentDag(dag, { recovery: true })          ← pauseAgentDag / resumeAgentDag
agent-orchestration-store.ts    saveAgentDag(dag)
agent-orchestration-store.ts    saveAgentDag(dag, { recovery: true })          ← retryAgentDag
agent-orchestration-store.ts    saveAgentDag(dag, { recovery: true })          ← recoverInterruptedAgentDags
orchestration-protocol.ts       saveAgentDag(dag)
```

**为什么错**:HTTP 触发的 cancel/retry/state-edit 在 runner 正处于 `Promise.all` 中途时读-改-写,整文档 last-write-wins。`else` 分支保留了 token 所以写入不能**降低** fence,但它**完全覆盖节点状态**。

真正糟糕的是同文件里的跨记录不变量(在 `saveAgentDag` 内,搜索 `agent_dag_task_status_mismatch`):

```ts
if (task.status !== node.status) throw ... { code: "agent_dag_task_status_mismatch" }
```

一旦被过期写入弄脱同步,**此后对该 DAG 的每一次 `saveAgentDag` 都抛异常**。而恢复路径本身也走 `saveAgentDag` —— 记录变成**永久不可写**,正常 API 救不回来。

**先写失败测试**(必须):在 runner 的 `Promise.all` 中途 cancel 一个 DAG,断言之后的 `saveAgentDag` 抛 `agent_dag_task_status_mismatch`。先看到红,再动手。

**修法**:
- 对 `status === "running"` 的 DAG **强制要求 fence**,缺失时抛一个可映射为 HTTP 409 的错误(新错误码,例如 `agent_dag_fence_required`)。
- 非 runner 的变更器有两个选择:(a) 获取租约后传 fence;(b) 排队成 intent 由 runner 在循环边界应用。**代码里 `applyResolvedHumanGates`(在 `agent-dag-runner.ts`)已经是 (b) 的形状,优先复用这个模式**,不要新造机制。
- 注意 `recoverInterruptedAgentDags` 是清扫器,它的语义是「接管无主 DAG」,需要单独考虑:它应当跳过持有活跃租约的 DAG(现有实现已有此逻辑,确认不要破坏),而不是强制要 fence。

**不要**为了绕过异常而删掉 `agent_dag_task_status_mismatch` 检查 —— 那个不变量本身是对的。

**验收**:新增测试覆盖 (1) running 状态无 fence 写入被拒;(2) 并发 cancel 后 DAG 仍可写;(3) 现有 `agent-dag-lease-fencing.test.ts` 保持通过。

---

### A2 · `LT-1` · HTTP 会话路由跑完整 provider 轮次却不加轮次租约

**文件**:`services/control-plane/src/app.ts`

**锚点**:`app.post("/api/sessions/:sessionId/messages"` 路由(约 `:19237`)→ 内部调用 `buildModelBackedSessionConversationReply`(约 `:19607`)。

**现状**:该路由整个函数体内**没有任何** `acquireConversationTurnLease` / 409 / 委托。全文件 `acquireConversationTurnLease` 只出现一次,在 `streamSessionConversationTurn`(约 `:8697`,WebSocket 路径)。

对照:WebSocket 路径是老老实实拿租约的。**整套 fencing 设计在普通 HTTP 路径上被绕过。**

**为什么错**:
- 两个并发 POST 都调 `beginTaskCheckpoint`,各自 supersede 对方的 checkpoint,然后各自从过期的内存副本写 `long_task_runtime`。
- 更糟:一个持有效租约的 WebSocket 轮次和一个 HTTP POST **可以同时对同一个沙箱执行工具调用**。`path_claims` 冲突检测(在 `conversation-coding-workspace.ts`)只在 `actorKey` 不同时触发,而这两个轮次共享同一个 —— 检测不到。
- 失败方有时被 `assertLifecycleTransition` 抛出,但结果是 **500 而不是干净的 409**。

**先写失败测试**(必须):并发两个 POST 到同一 session,断言只有一个成功创建 checkpoint、另一个得到 409。先看到红。

**修法**(二选一,倾向后者):
- (a) 路由体包上 `acquireConversationTurnLease` / `releaseConversationTurnLease`,冲突返回 409 `conversation_turn_in_progress`,并确保 `finally` 里释放。
- (b) **让该路由委托给 `streamSessionConversationTurn`** —— 消除两条并行实现,一次性解决而不是加第二处租约代码。如果两条路径的响应形状不同,用一个适配层收敛。

**验收**:并发 POST 得到 409 而非 500;单个 POST 行为不变;现有 `conversation-turn-lease.test.ts` 保持通过。

---

## 批次 B — 上下文尺寸与预算(今天就在造成硬失败和成本浪费)

### B1 · `PRV-4` · 上下文窗口是 per-connection 而非 per-model,默认 512K

**文件**:`services/control-plane/src/provider-connection-store.ts`(主),`agent-runtime-store.ts`,`agent-capability-resolver.ts`,`conversation-provider.ts`

**锚点**:`DEFAULT_PROVIDER_MAX_INPUT_TOKENS`(= `524_288`)、`normalizeTokenLimit`、`max_input_tokens`

**现状**:一个 connection 带一个 `models[]` 数组,但**所有模型共享同一个 `max_input_tokens`**。`agent-runtime-store.ts` 还把它当作模型属性上报成 `context_window`。

**为什么错**:一个暴露 128K 模型的 kimi connection 和一个暴露 200K 模型的 Anthropic connection **都默认 512K**。所有派生预算都错:压缩阈值 = `max_input_tokens × context_compression_threshold_percent/100`(默认 75%)≈ 393K,所以对 128K 模型**压缩永远不会触发** —— 请求直接在 provider 侧硬失败成一个**不可重试的 400**。

另外 `normalizeTokenLimit` 对非整数或越界值**静默回退到默认**而不是报错。

**修法**:
- 引入 per-model 描述符,形如 `{ model: string; context_window: number; max_output_tokens: number }`,由 `resolveModel`(在 `conversation-provider.ts`)解析。
- connection 级 `max_input_tokens` 保留为 **override**,不再是唯一来源。
- `normalizeTokenLimit` 对非法输入**拒绝并报错**,不要静默默认。
- 需要一条数据迁移:现有 connection 记录没有 per-model 字段。参考 `provider-connection-lifecycle.ts` 里已有的迁移模式,不要新造。

**验收**:一个声明 128K 模型的 connection,压缩在接近 128K×75% 时触发而非 393K;非法 token 限值被拒绝。

---

### B2 · `PRV-5` · 工具结果在产生它的那一轮完全无界

**文件**:`services/control-plane/src/conversation-provider.ts`,`conversation-tools.ts`

**锚点**:`compactToolResultContent`、`compactProviderRequestHistory`、`MAX_TEXT_BYTES`(在 `conversation-tools.ts`,= `256 * 1024`)

**现状**:`compactToolResultContent` 只在 >1024 估算 token 时启动,且**只能从** `compactProviderRequestHistory` 进入,而后者在 `pressure < threshold` 时早返回 null。但单次 `workspace_read_text` 可返回 256KB,每轮最多 16 个工具调用。

**为什么错**:16 × 256KB 原样 append 进 `requestHistory` 并在下一轮**整份重发**。配合 B1 那个 ~393K 的默认阈值,**没有任何东西会截断它**。这是现实中最可能的上下文爆炸路径,而且是**成本乘数** —— 同一份 payload 每轮都重发。

**修法**:在**摄入时**截断 —— 每个工具结果进入 `requestHistory` 前就限制其序列化尺寸,**与聚合压力无关**。保留 `compactToolResultContent` 已有的「结构化摘要 + 头尾摘录」格式,不要改成粗暴截断。

**注意**:B1 和 B2 是一对。B1 修好后 B2 的紧迫性下降但不消失 —— 单轮 4MB 仍然过大。两条都要做。

---

### B3 · `LT-3` · 长任务预算只在昂贵操作**之后**检查

**文件**:`services/control-plane/src/app.ts`,`conversation-provider.ts`

**锚点**:`buildLongTaskRuntimeState`(在 `app.ts`,约 `:3655`)、`streamProviderConversationReply` 的 `while (true)` 主循环(在 `conversation-provider.ts`)

**现状**:`long_task_runtime` 在 `conversation-provider.ts` 里出现 **0 次**(已实测确认),所以主循环完全不感知挂钟时间、累计 token 或轮次数。`buildLongTaskRuntimeState` 只在 provider 返回**之后**被调用。

**为什么错**:`max_wall_time_ms`(默认 2h)和 `max_total_tokens`(默认 4M)**拦不住任何东西**。单轮可以烧 32 工具轮 × 524k 输入 ≈ 1600 万 token,最后才发现自己 exhausted。挂钟预算好歹有 30 分钟单轮超时兜底,**token 预算没有任何兜底**。任务在 t=1h59m 还能启动一个新轮次再跑 30 分钟。

**修法**:
- `beginTaskCheckpoint` 里在持久化 `in_progress` **之前**先查 `exhausted`。
- 把一个**单调 deadline**(见 B4)和剩余 token 配额传进 `streamProviderConversationReply`,在 `while (true)` 循环体**顶部**检查,超限时以 `incomplete` 完成契约 break —— 复用现有的 `incomplete` 路径,不要新造终止语义。

**这条改动小、直接影响生产成本,是本批次性价比最高的一条。**

---

### B4 · `LT-4` · 挂钟时间驱动预算;NTP 校正或休眠唤醒会误判

**文件**:`services/control-plane/src/app.ts`,`task-checkpoint-store.ts`,`conversation-turn-lease-store.ts`

**现状**:全路径无 `process.hrtime` / `performance.now()`(已实测确认)。预算用 `Date.now() - Date.parse(startedAt)`。

**为什么错**:
- 时钟**向后**调 → `elapsedMs` 负 → `Math.max(0, ...)` → **预算静默重置**,失控任务白拿两小时。
- 时钟**向前**跳 → 健康任务瞬间耗尽掉进 `waiting_human`。
- 租约更糟:向前跳使活跃租约过期,另一轮次拿到租约,原轮次下次 `assertTurnLease()` 在工具循环中途抛异常 —— **而副作用已经落盘**。

**为什么对这个产品尤其要紧**:主要宿主是 Electron 桌面应用,**笔记本挂起/恢复是日常而非异常**。

**附带的排序缺陷**:`listTaskCheckpoints` 和 `markInterruptedCheckpointsForRecovery` 都按 `updated_at.localeCompare` 排序。同毫秒内两次转换按随机 UUID tie-break,**可能选错 latest**。记录里已有单调的 `version` 字段没被用于排序。

**修法**:
- 进程内预算用 `process.hrtime.bigint()`;持久化时在 ISO 时间戳旁存一个单调锚定的 duration。
- 租约比较 `heartbeat_at` **增量**而非绝对 `expires_at`。
- 排序改 `(version, updated_at)` 复合键。

---

## 批次 C — 桌面信任边界

### C1 · `UX-1` · Electron 同意对话框由它本该约束的渲染进程自己作答

**文件**:`apps/desktop/electron/main.cjs`

**锚点**:`showStudioMessageBox`、`pendingStudioDialogs`、`ipcMain.handle("my-mate:dialog:respond", ...)`、`assertTrustedSender`、`STUDIO_ORIGIN`

**现状**:`showStudioMessageBox` 里已经有原生 `dialog.showMessageBox`,但**只是「窗口不在 Studio origin」时的兜底**:

```js
if (!target || target.isDestroyed() || target.webContents.isLoadingMainFrame()
    || new URL(target.webContents.getURL() || STUDIO_URL).origin !== STUDIO_ORIGIN) {
  return await dialog.showMessageBox(...);   // ← 只有非 Studio origin 才走原生
}
// Studio origin 上仍然 IPC 委托给渲染进程,并从 my-mate:dialog:respond 收答案
```

**自我批准路径完好无损。** 渲染进程收到 `requestId` 后,`my-mate:dialog:respond` 只校验 sender origin,**从不校验是否有人真的点了**。

**为什么错**:Studio origin 内任意脚本可以枚举待处理的 `requestId` 并自我批准。这道门控制着:MCP 进程 spawn(任意 `command`/`args`)、workspace change-set 写入、以及每一个 T3 破坏性操作。

放大因素:
- `STUDIO_ORIGIN` 是一个**未认证的 loopback 端口**,却是全部 IPC 通道的**唯一**凭据(`assertTrustedSender`)。
- `apps/desktop/src/service-supervisor.cjs` 的 `startOne` 在裸 `response.ok` 上就接管任何已在监听的服务。control-plane 有 token 认证的健康探测,**studio 和 gateway 没有**。先抢占该端口的本地进程会拿到 attach 上来的 preload bridge。

**整个产品的前提是「用户批准 agent 能对自己机器做什么」。当前的批准层提供的是 UI 上的安心感,不是被强制的边界。**

**修法**:
- **所有进程 spawn / 文件系统写入 / T3 批准改用原生 `dialog.showMessageBox`**,不走渲染进程。如果需要保留富文本审批卡片的 UI,用一个独立的 `file://` 窗口配自己的 preload,不要复用 Studio origin。
- `service-supervisor.cjs`:三个服务统一要求 token 探测,停止接管非托管服务。
- 保留 `pendingStudioDialogs` 的超时清理逻辑(`clearTimeout` + `resolve(cancelId)`),那部分是对的。

**验收**:在 Studio devtools 里尝试直接触发 `my-mate:dialog:respond` 应无效;spawn MCP 时弹出原生框;`apps/desktop` 70 个测试保持通过。

---

### C2 · `UX-2` · 持有 preload bridge 的唯一页面没有 CSP

**文件**:`apps/desktop/electron/main.cjs`(锚点:`configureSessionSecurity`)

**现状**:全文无 `onHeadersReceived`、无 `Content-Security-Policy`(已实测确认)。`apps/studio/index.html` 无 CSP meta,`apps/studio/server.mjs` 只发 `content-type`。

对照:`apps/desktop/electron/startup.html` 锁得很严,`apps/desktop/src/workspace-preview.cjs` 也设了 CSP —— **唯独最特权的那个页面没有**。而它通过 `innerHTML` 渲染 agent 产出的 markdown 和 Mermaid。

**修法**:在 `configureSessionSecurity` 里通过 `onHeadersReceived` 注入 CSP,这样 studio server 无法削弱它。

**注意**:Studio 用 `innerHTML` + DOMPurify 渲染 markdown,CSP 需要允许其正常工作。**先跑 `npm --prefix apps/studio run check` 的视觉回归确认没打断渲染**,再收紧策略。DOMPurify 和 `escapeHtml` 目前是正确的,CSP 是**第二道**防线而非替换。

---

## 批次 D — 二次复杂度(决定 8 小时任务是否可行)

### D1 · `LT-5` · 每个轮次边界重读并重解析全部 session 消息

**文件**:`services/control-plane/src/app.ts`,`session-message-store.ts`,`task-checkpoint-store.ts`

**锚点**:`buildLongTaskRuntimeState` 里的 `listSessionMessages(session.session_id)`;`getTaskCheckpointSessionAggregate`

**现状**:`listSessionMessages` 列目录后 `readJson` **每个**文件,无上限,全量排序。

**为什么错**:长任务上是 O(消息数) 磁盘读 × 每轮 = **O(n²)**,在热路径上,纯粹为了累加本可增量维护的 token 计数器。**分页 helper `listRecentSessionMessages` 已经存在于同文件却没被用。** SQLite 后端下更糟:每次 `readJson` 是一次 `spawnSync` Python 解释器,**每条消息每轮一次进程 fork**。

**修法**:把累计计数器存到 checkpoint 上增量累加,全量扫描只作为**修复路径**保留。

---

### D2 · `LT-8` · 操作账本无界增长且每次写全量重序列化

**文件**:`services/control-plane/src/conversation-coding-workspace.ts`

**锚点**:`operation_ledger`、`path_claims`、`MAX_COMMAND_OUTPUT_BYTES`(= 4MB)、`saveTransaction`

**现状**:`operation_ledger` 和 `path_claims` **完全没有上限**(第一轮只修了幂等键的 `status` 过滤,没加界)。每条账本项内嵌完整 `result`,命令类最多 4MB stdout/stderr。

**为什么错**:50 次命令调用 → `current.json` 可达 200MB,而**后续每一次操作都要完整读回并完整重写** —— 二次 I/O 加二次峰值内存。幂等查找还是数组线性 `.find()`。

对照:`task-checkpoint-store.ts` 的 `transitions` 封顶 50 —— **有界是对的,这里缺同样的界**。

**修法**:
- `operation_ledger` 封顶 + 溢出摘要(参考 `transitions` 的做法)。
- 大 stdout 存旁文件只留指针,不要内嵌。
- 幂等键用 `Record` 索引而非扫数组。
- 考虑改成 append-only 账本文件而非整体重写。

**不要**破坏第一轮刚修好的「只在 `status === "succeeded"` 时短路」逻辑。

---

### D3 · `LT-10` · checkpoint 转换与 session 写入不原子

**文件**:`services/control-plane/src/app.ts`

**现状**:checkpoint 写入和 `saveSession(session)` 分开落盘,中间无事务(已实测确认该区间 `runJsonStorageTransaction` 出现 0 次)。而 `runJsonStorageTransaction` **已存在于 `storage-backend.ts`**。

**为什么错**:崩在两者之间会留下 `checkpoint.status = "completed"` 而 `session.status` 仍是 working,或 `waiting_human` 而无 `pending_decision`。重启时 `markInterruptedCheckpointsForRecovery` **只修 `in_progress`,这个状态不自愈**。

**修法**:把 checkpoint 转换 + session 保存包进 `runJsonStorageTransaction`。注意该函数是同步 buffer-and-commit,**跨 `await` 不提供隔离** —— 确保包裹的区间内没有 provider 调用。

---

### D4 · `LT-2` · 自动续跑是 JS 栈递归

**文件**:`services/control-plane/src/app.ts`

**锚点**:`runSessionConversationTurn` 递归调用自己(3 处:约 `:8190`、`:8639`、`:8758`)

**为什么错**:每层保留完整栈帧,局部变量含 `streamedText`、整个消息数组、`providerEvidence`、`requestHistory`。8 次 resume × 32 工具轮 → 单请求持有一条 async 帧链数小时,**每层状态都活着无法 GC**。这很可能是 `docs/84` 自己承认的「短程堆斜率为正」的来源。

递归本身**不检查深度**,守卫读的是被递归调用就地 mutate 的记录。一旦有路径以 `resumeFrom: null` 重入,`resume_attempts` 归零,界就丢了。

**修法**:改成 `while` 循环,用一个**权威的本地计数器**,每轮从 checkpoint 显式重载状态。三处递归点需要统一收敛到同一个循环。

**这条改动最大,放在批次 D 最后做,且必须在 A2 之后**(A2 可能把 HTTP 路径也并进来)。

---

## 批次 E — 可观测性与正确性收尾

### E1 · `DAG-3` · Fanout 重写 `depends_on` 但从不克隆 `edges`

**文件**:`services/control-plane/src/agent-dag-runner.ts`

**锚点**:`materializeAgentDagFanout`、`explicitRouteState`

**现状**:全文件 `edges.push` / `.edges =` 出现 **0 次**(已实测确认)。fanout 把 `depends_on` 从 1 项展开成 N 项,但不动 `edges`。而 `explicitRouteState` 要求边推导的源集合与 `depends_on` **精确相等**。

**为什么错**:展开后该检查必然失败,节点**静默退回 legacy `depends_on` 语义** —— 放弃条件边、端口和优先级,**整个下游子图**。无告警、无事件。文档承认这是刻意的(`docs/76`),但**运行时完全不可见**,意味着条件路由和 fanout 在实践上互斥。

**修法**(二选一):
- (a) 在 `materializeAgentDagFanout` 里连带物化 edges —— 完整修复。
- (b) 至少在 `explicitRouteState` 的不匹配分支发一个 `route.degraded` 事件,让静默语义降级**变得可观测**。

如果时间有限先做 (b),但要在代码注释里标明 (a) 是最终目标。

---

### E2 · `DAG-5` + `UX-4` · 取消是进程内的(两处同一形状,一起设计)

**文件**:`services/control-plane/src/agent-dag-runner.ts`(DAG),`services/control-plane/src/app.ts` + `conversation-websocket.ts`(会话)

**现状**:
- DAG:`cancel()` 只 abort 内存里的 `controllers` map;不是租约持有者时**静默 no-op**。真正的 owner 要到 `Promise.all` 全部 resolve 后才重读持久状态。
- 会话:**没有任何 HTTP 取消路由**(已实测确认 `conversation/interrupt` 不存在)。Stop 按钮映射到服务端 `AbortController`,但那个 controller 只在持有轮次的进程内存里。轮次持有 30 分钟持久租约,**socket 一断任务就卡死并持续烧 token,用户没有任何可达的停止手段**。

**修法**(统一设计):
- 引入一个持久的 `cancel_requested` 标志,写在租约或 DAG 记录上。
- DAG:由已有的心跳(按 TTL/3 运行)检查该标志并转成本地 abort。
- 会话:新增 `POST /api/sessions/:sessionId/conversation/interrupt`,写标志;轮次循环内检查。
- 两者都要**跨进程生效**。

注意 `workspace_run_command`(最长 900 秒)打不断 —— 这是已知限制,在注释里记录即可,不要为此引入 SIGKILL 逻辑。

---

### E3 · `UX-3` · 对话记录静默截断到 40 条且无法访问历史

**文件**:`apps/studio/src/app.js`

**锚点**:`getVisibleOrchestratorMessages`(结尾 `.slice(-40)`,约 `:19042`)

**现状**:头部计数显示的是**截断后**的长度 —— UI 主动误报对话实际有多长。同时客户端保留 500 条(`workspace-snapshot-model.js`),服务端每次 replay 分页 1000 条且有真实 gap 信号。**全库没有加载更早消息的入口。**

**为什么错**:`.slice(-40)` 实际上**就是**当前的性能策略(`docs/43` 把虚拟化列为待办)。对一个主打长任务的产品,这是功能缺失而非性能取舍。倒数第 41 条消息就是没了。

**修法**:基于内存里已有的 500 条 + 已存在的 replay 分页,加一个「加载更早」控件;计数显示**真实总数**。

**注意**:`app.js` 是 25,466 行单文件,`render()` 从 548 处调用。改动请局部化,不要触碰事件委托结构(见禁止改动区)。

---

### E4 · 剩余小修(可并行,互不冲突)

| 条目 | 文件 | 修法 |
|---|---|---|
| `PRV-7` | `conversation-provider.ts` | `assertSelectedModelUsed` 已提前到流处理器内(`:2116`/`:2201`),但 `:2556`/`:2918` 的非流式路径仍在末尾。统一提前到首个响应 |
| `PRV-8` | `conversation-provider.ts` | `reportedInputTokens + estimatedInputTokens` 仍在相加(`:2583`/`:2638`)。上报与估算**分字段保存,永不相加**;缺失上报标 `unavailable`。同时捕获 `cache_read_tokens`/`cache_write_tokens`/`reasoning_tokens`(runtime-worker 的 `provider-adapters/utils.ts` 已有正确做法可参考) |
| `PRV-11` | `planner/llm-claude.ts` | `new Anthropic({ apiKey })` 直连,绕过托管凭据/验证状态/workspace 作用域/Windows TLS 处理。改走与对话轮次相同的 connection 解析 |
| `PRV-12` | `conversation-provider.ts` | `model_policy.fallback_models` 被持久化但 `resolveModel` **从不读取**,是死配置。要么实现 fallback,要么**删掉该字段**。另加 per-connection 熔断器(`capability-registry.ts` 已有工具级熔断器可参考) |
| `PRV-13a` | `conversation-provider.ts` | `readSseEvents` 的 `JSON.parse` 无保护,代理返回的畸形帧会抛出整轮。改成跳过并计数 |
| `PRV-13b` | `planner/llm-claude.ts` | 超时用 `setTimeout` 竞速但**不传 `AbortSignal`** 给 `client.messages.create`,请求继续跑并计费。传 signal |
| `PRV-13c` | `config.ts` | `Number(process.env.MY_MATE_PLANNER_LLM_MAX_TOKENS \|\| 1024)` 畸形值产出 `NaN` 直接作为 `max_tokens` 发出。校验并 clamp |
| `DAG-6` | `agent-dag-runner.ts` | DAG 级 `max_runtime_seconds` 只在批次之间检查,无 deadline 传播 —— 剩 60s 也会启动预算 3600s 的节点。启动时算 DAG deadline,把 `min(节点预算, DAG剩余)` 传进 per-node `setTimeout` |
| `LT-9` | `task-checkpoint-store.ts` | 续跑就地 mutate,8 次尝试共享一条记录,per-attempt 证据全丢;`resume_from_checkpoint_id` 是死字段(仍为 `null`)。每次 resume 写**新** checkpoint 并串链 |
| `LT-13` | `app.ts`, `task-checkpoint-store.ts` | 启动恢复串行无并发上限、无租约预检;`markInterruptedCheckpointsForRecovery` 绕过 `normalizeCheckpoint` 且只取排序后 `[0]`(其他孤儿 `in_progress` 永久搁死)。加并发上限 + 走 normalize + 遍历全部非终态记录 + 租约争用标 `deferred` 而非 `failed` |
| `UX-5` | `apps/studio/src/app.js` | 全量重渲染破坏焦点(滚动有保留,焦点没有;关模态框后焦点丢到 `<body>`)。在现有滚动保留**旁边**加焦点捕获/恢复;DAG 轮询改用 `renderTaskWorkspaceSurface` |
| `UX-6` | `apps/studio/src/app.js` | 流式输出无 `aria-live`,屏幕阅读器全程静默。**保持 40ms 流不进 live region**(那是对的),补一次**完成播报**;补 label 关联;校验失败设 `aria-invalid` |
| `UX-10` | `conversation-websocket.ts` | WS 升级不校验 session 属于调用者 workspace;`conversation.connected` 会用 0 **覆盖**别人 session 的 cursor。加 workspace 校验;另加 ping/pong、`maxPayload`、`bufferedAmount` 背压、修监听器泄漏 |
| `UX-11` | `apps/studio/src/app.js`, `conversation-timeline-model.js` | 完整 `zh`/`en` 目录**已存在**但被硬编码 locale 击败(`conversationTimelineCopy(locale = "zh")`,`app.js` 传字面量 `"zh"`)。把 locale 变成真参数并从一处统一决定 |
| `INF-2` | `provider-secret-store.ts` | `localMasterKey()` 把主密钥写进**与密文同一目录**。桌面端走 Electron `safeStorage`(`apps/desktop/src/studio-credential-vault.cjs` 已有正确模式);服务端要求显式 `MY_MATE_PROVIDER_SECRET_KEY`,回退时**打印明确告警**。另给 `decodeConfiguredKey` 加最小长度校验(当前 3 字符弱密钥也被 sha256 兜底接受) |
| `INF-6` | `app.ts` | agent-run/DAG 事件 SSE 每 250ms **轮询磁盘 JSON**,每客户端每秒 4 次。而会话路径已用真 pub/sub(`conversation-event-store.ts` 的 `subscribeConversationEvents`)。把该模式镜像过去 |
| `INF-9` | `.gitignore` | 当前逐目录枚举 `services/control-plane/data/*`,新增子目录默认不被忽略,已泄漏 `agent-dag-evidence/`、`browser-previews/` 等。改成整目录忽略 + 白名单必要种子文件。另清理根目录 7 个 `tmp-*.log` |

---

## 需先复现的第三条

### `LT-11` · 循环内压缩中途存 session,与轮次末写入竞争

**文件**:`services/control-plane/src/conversation-provider.ts`,`app.ts`,`session-store.ts`

**现状**:`compactProviderRequestHistory` 对传入的内存对象调 `saveSession`;轮次末 `app.ts` 用更早读取构建的同一对象再存。`saveSession` 是整记录读-改-写,**无 version/CAS**。

**先写失败测试**:轮次进行中从另一路径改 session metadata(审批流 / change-set apply / schedule runner),断言该改动在轮次结束后**仍存在**。先看到红。

**修法**:给 `SessionRecord` 加乐观并发 version,或把轮次中途写入收窄成 metadata patch。

---

## 禁止改动区(会被误当成冗余清理掉)

以下每一处都比多数生产项目更细致。**误删任何一条,都是用一个真实缺陷换掉一个已解决的难题。**

| 位置 | 是什么 | 为什么不要动 |
|---|---|---|
| `conversation-provider.ts` 的 `fetchProviderResponse` | 首字节超时 + body chunk 重放。`fetch()` 在响应头到达就 resolve,这段保持 deadline 活跃直到真正收到 body chunk,再把已读的第一块拼回新 ReadableStream | 解决了空 SSE 流让 UI 干等 30 分钟。看起来"绕",每步都必要 |
| `provider-fetch.ts` 的 Windows TLS 信任库恢复 | 平台特定恢复逻辑 | 注释解释了 why |
| `provider-fetch.ts` 的「副作用后不重放」不变量 | `providerFetchWithRetry` 的幂等性保证 | 思路是**对的**。改延迟计算时**不要放宽这个不变量** |
| `live-endurance-evidence.ts` | 拒绝让 `estimated_capacity_tokens` 变成 `reported_acceptance: passed`;synthetic 模式强制 `not_applicable` | 被自己看板坑过的工程师才会写的守卫。**代码比文档诚实** |
| `conversation-provider.ts` 压缩的「收益<10% 且压力<95% 时放弃」 | 反抖动守卫 | 看起来像可删的提前 return,实际防的是压缩循环 |
| `packages/shared-types/src/domain-lifecycle.ts` | 声明式生命周期 + 启动时自校验 + 显式 `{recovery:true}` opt-in | 全项目设计最好的一层。状态机改动应**通过**它而非绕过 |
| `agent-dag-lease-store.ts` | O_EXCL 租约 + 单调 fencing token | DAG 崩溃恢复的基础。A1 是**扩大** fence 使用范围,不是替换机制 |
| `agent-dag-runner.ts` 防 reviewer 逃逸的守卫 | 阻止被拒 reviewer 通过模型自撰 `outcome: success` 逃逸 | 刻意守卫,非冗余判断 |
| `agent-orchestration-store.ts` 的 `agent_dag_task_status_mismatch` | node/task 状态跨记录不变量 | 不变量本身**是对的**。A1 的问题是无 fence 写入弄脏它,**不要为绕过异常而删检查** |
| `agent-orchestration-store.ts` 的 `assertAgentDagGraphAcyclic` | 第一轮刚加的环检测(显式栈 + 同时遍历 `depends_on` 和 `edges`) | 刚修好的,不要动 |
| `planner/rule-based.ts` 的 CJK bigram 分词 | 第一轮刚加,用 `\p{Script=Han}+` 单独识别后切 bigram | 刚修好的,实测两个语序共享 4 个 bigram |
| `planner/local-semantic.ts` 的 `hasDomainCue` | 第一轮刚加,ASCII cue 走 Unicode-aware 边界 | 刚修好的。注释说明了为何不用 `\b` |
| `provider-fetch.ts` 的 `jitteredExponentialDelay` + `MAX_PROVIDER_RETRY_AFTER_MS` | 第一轮刚加 | 刚修好的 |
| `conversation-provider.ts` 的 `throwIfProviderStreamError` | 第一轮刚加,两个 SSE 处理器都接上了 | 刚修好的 |
| `app.ts` 的 `proposalApprovalActor` | 第一轮刚加,只从 principal 推导审批人 | 刚修好的 |
| `app.ts` 的 `/internal/` 三凭据校验 | 第一轮刚加 | 刚修好的 |
| `planner/llm-claude.ts` 的结构性输出校验 | 模板 id、边、无环、到终点可达、评审门不可绕过,全部对服务端真相校验 | 全项目最好的提示注入防御。修法是**给非 LLM provider 也加上**,不是削弱这里 |
| `conversation-coding-workspace.ts` 的 change-set 安全 | 密钥路径拒绝表、符号链接穿越拒绝、乐观并发哈希、备份/journal 回滚 | 基于完整性的安全模型,扎实 |
| `apps/desktop/electron/main.cjs` 的窗口加固 | `contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`、`webSecurity:true` | 全部窗口都正确,全库无不安全取值。C1/C2 是在此基础上**补** |
| `apps/desktop/src/studio-credential-vault.cjs` | `safeStorage` 且显式拒绝 Linux `basic_text` 回退 | 比多数出货应用好。`INF-2` 应**复用**此模式 |
| `assertPublicBrowserUrl` | 会做 DNS 解析的 SSRF 守卫 | 完整,不要简化 |
| `apps/studio/src/app.js` 的 `escapeHtml` + DOMPurify 配置 | 正确实现,被用了 1190 处;markdown 走限制性白名单 | XSS 卫生扎实。C2 的 CSP 是**第二道**防线 |
| `apps/studio/src/app.js` 的事件全委托 | 模块作用域一次性绑定 | 这是为什么全量重渲染不泄漏监听器。`UX-5` 改焦点时不要动委托结构 |
| `apps/studio/src/app.js` 的滚动位置保留 | 重渲染时保留 scroll | `UX-5` 是在它**旁边**加焦点保留 |
| `conversation-event-store.ts` 的 gap/保留信号 | 事件缺口与保留策略信号 | 比消费它的 UI 质量更高。`UX-3` 应**利用**其已有分页 |
| `task-checkpoint-store.ts` 的 `transitions` 封顶 50 | 有界历史 | 有界是对的。`LT-8` 说的是账本**缺少**同样的界 |
| `storage-backend.ts` 的 temp+rename 原子写 | 含 Windows `EACCES`/`EBUSY`/`EPERM` 重试 | 平台细节,注释解释了 why |
| `desktop-runtime-guard.ts` | `MY_MATE_ENABLE_LEGACY_RUN_CREATION` 置位时硬拒启动桌面控制面 | 显式启动守卫,把 legacy 挡在生产外 |
| `agent-dag-runner.ts` 的有界循环护栏 | 迭代/token/成本/运行时上限 + 无进展 + 重复工具调用熔断 | 比典型实现完整得多 |
| `apps/cli/src/` 的结构 | 一命令一文件,最大 296 行 | 拆巨石时的**目标形态参考** |

另外两个统计说明代码卫生水平,请维持:全库 **TODO/FIXME/HACK 为 0**,**真正空的 catch 块为 0**(361 处 catch 全部至少有注释或处理)。

---

## 已完成、不要重复处理

第一轮已修复并**经我实测验证**通过:

`INF-1`(bind loopback + `/internal/` 三凭据校验 + dev 身份需显式开关)、`INF-4`(Studio 与 Desktop check 脚本改 `readdirSync` 遍历,37 个测试文件全纳入)、`PRP-1`/`ZH-1`(CJK bigram 分词)、`PRP-2`(`no_intent_signal` fail-closed)、`PRP-3`(`proposalApprovalActor` + 独立 `proposal.approve` 权限)、`PRP-5`(Unicode-aware cue 边界)、`PRV-1`(流中途 error 检测 + `unknown` 判 `incomplete`)、`PRV-2`(`Retry-After` 独立上限)、`PRV-3`(jitter)、`PRV-6`(不再从对话路径降级 connection + 显式选定失败关闭)、`LT-7`(幂等键只在 succeeded 短路)、`DAG-1`(运行时环检测,显式栈 + 双表遍历)。

---

## 完成标准

- 每批结束跑完四条验证命令,**全绿**。
- `DAG-2`、`LT-1`、`LT-11` 三条必须有先红后绿的定向测试。
- 不要提交 `services/control-plane/data/` 下的运行时 JSON。
- 报告时**如实说明**:哪些做完了、哪些没做、哪些改法与建议不同及原因。测试失败就直接说失败并附输出,不要标记为「已知问题」绕过。
