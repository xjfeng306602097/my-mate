# 75 — Graph Engineering 设计 v1（送审稿）

日期：2026-07-28
状态：设计稿，未经评审；供 ChatGPT 审核后修订
上游依据：`tmp/research/06-graph-engineering.md`（n8n / Airflow / Dagster / Temporal / LangGraph 调研综合结论）
范围：落地顺序表前 3 项 —— GE-1 节点内嵌 I/O 预览、GE-2 条件边路由入审计、GE-3 Grid 矩阵监控视图

---

## 0. 设计目标与非目标

### 目标

1. 让"每个节点上次运行真实输入/输出了什么"成为一次点击可达的事实（n8n 的标杆体验），且全部来自 Evidence V2，不新增第二份事实源。
2. 让"为什么走了这条分支"成为可审计、UI 可见的一等公民数据（Temporal event history / LangGraph 条件边的共同能力，my-mate 当前最薄弱的一环）。
3. 让运行监控的默认视图从"节点连线图"换成"行=节点、列=run 的 Grid 矩阵"（Airflow Grid 验证过的线性可扩展监控面）。

### 非目标（本版明确不做）

- **不做画布式图编辑器**：agent 图运行时才定形，画布编辑与之天然冲突。图永远只读投影 + 干预点。
- **不做受控循环 / checkpoint 分叉**：协议新能力，留待 GE-4/GE-5 单独设计（需要预算熔断与人工升级的完整方案）。
- **不引入新词汇到人本面**：用户侧永远只有 Task / Decision / Result。"条件边""路由""节点"等词只允许出现在 Studio 运行视图与 API 层。
- **不改执行语义**：本版全部是"记录与呈现"层的增强，agent-dag-runner 的调度/重试/join 逻辑零改动。

### 词汇纪律（贯穿全文）

| 层 | 允许词汇 |
|---|---|
| 人本面（Tasks/Inbox/Result） | Task、Decision、Result、质量标签、成本 |
| Studio 运行视图 | node、edge、run、route decision、input/output |
| 内核/协议 | DagDefinition、condition、edge_route_decision、Evidence |

---

## 1. 现状盘点（设计的事实基础，均已读码确认）

### 1.1 图模型（比预期完善）

`services/control-plane/src/orchestration-protocol.ts`：

- **节点 kind 已齐备**：`start/end`、`human_gate`（approval | input，含 `auto_resume`）、`condition`、`fanout`、`combine`、`agent_task`、`reviewer`（`nodeKind()`，L78-86）。
- **条件边已在模型层存在**：`AgentDagCondition { path, operator, value? }`，操作符 `exists | truthy | equals | not_equals | contains`（`condition()`，L102-108）。
- **join 策略**：`all | any | quorum`（L98-100）。
- **状态映射**：`AgentDagStateMapping { source_path, target_path, reducer: replace|merge|append }`（L110-118）。
- **运行时改图已存在**：`dag-patch-store.ts`（持久化 patch）+ `dag-proposal-store.ts`（提案评审流）。

### 1.2 缺口确认：条件边"有模型、无裁决记录"

`AgentDagCondition` 定义了条件，但**没有任何存储记录某次运行中某条边的求值结果**——`agent-run-event-store.ts` 的事件类型里没有路由裁决事件。这正是"为什么走了这条分支"回答不了的根因。

### 1.3 Evidence V2（GE-1 的底座，已够用）

`services/runtime-worker/src/evidence-normalizer.ts`：

- 四家 Provider 事件归一化为 `HarnessEvidenceEvent`，含 `WorkerEvidenceSource` / `WorkerEvidenceTrace`。
- **脱敏在归一化层完成**（`redactValue()`：Bearer / api_key / token / secret 模式 + 调用方声明的 sensitive paths），记录 `changed` 状态——预览层直接可用，不需要二次脱敏。
- **大载荷自动外溢**：>32KB（`MAX_INLINE_EVIDENCE_BYTES`）写入 `.my-mate/evidence/<run_id>/<node_run_id>/<seq>.json`，元数据带 `storageUri + sha256 digest + sizeBytes`——天然支持"预览摘要 + 按需取全文"。

### 1.4 运行事件存储

`services/control-plane/src/agent-run-event-store.ts`：`AgentRunEventRecord { event_id, agent_run_id, sequence }`，按 run 分目录顺序 JSON 落盘，带 `_cursor.json` 游标与 `_idempotency/` 幂等记录。GE-2 的新事件类型直接挂这套机制。

### 1.5 Studio 运行视图

`apps/studio/src/`：

- `runtime-graph-model.js`：已聚合 usage/token/cost completeness（`buildUsageSummary()`），已有 `edgeConditionLabel()`（L99-107，现在显示的是静态条件定义）与 `edgeTone()`（L113-119，已支持 `skipped/blocked/active/satisfied/pending` 五态——**展示层已准备好，缺的是真实裁决数据驱动**）。
- `runtime-node-drawer.js`（202 行）：节点抽屉已存在，GE-1 是往里加 I/O 内容区。
- `dag-layout.js` + `runtime-graph-view.js`：连线图渲染。
- `lifecycle-status-model.js`：统一状态色调 `lifecycleStatusTone("node", status)`——Grid 视图复用同一映射，零新颜色。

---

## 2. GE-1 — 节点内嵌 INPUT/OUTPUT 预览（节点证据抽屉）

参照：n8n 节点内嵌 INPUT/OUTPUT 实时预览。原则：**证据已存在，本项只做读取 API + 抽屉交互，零执行层改动。**

### 2.1 协议/存储

不新增存储。节点 I/O 从两类已有来源派生：

| 数据 | 来源 |
|---|---|
| 节点输入（任务 prompt、状态映射后的输入态） | `AgentRunEventRecord` 中节点启动事件 + `AgentDagStateMapping` 求值结果 |
| 节点输出（产出、usage、产物引用） | Evidence V2 归一化事件 + `.my-mate/evidence/` 外溢文件 |
| 契约校验结果 | `dag-state-contract.ts` 的 `assertContractValue()` / `expectedContractArtifacts()` 已有判定 |

### 2.2 新增读取 API（control-plane）

```
GET /api/agent-runs/:agentRunId/nodes/:nodeRunId/io
```

响应：

```json
{
  "node_run_id": "...",
  "node_id": "...",
  "input": {
    "state": "available | not_captured",
    "inline": { "..." : "≤32KB 内联 JSON" },
    "spill": null
  },
  "output": {
    "state": "available | spilled | not_captured",
    "inline": null,
    "spill": { "storage_uri": "workspace://...", "digest": "sha256:...", "size_bytes": 48211 }
  },
  "contract": {
    "defined": true,
    "satisfied": true,
    "expected_artifacts": ["report.md"],
    "validation_errors": []
  },
  "redaction": { "applied": true, "fields": 3 },
  "usage": { "token_completeness": "complete", "...": "复用 buildUsageSummary 的口径" }
}
```

诚实状态要求（不许破例）：

- `state` 三态显式区分"有数据 / 外溢待取 / **未捕获**"——未捕获就显示 `No input captured for this node.` 绝不渲染空白或伪造 `{}`。
- `redaction.applied=true` 时在预览头部显示"已脱敏 N 处"，呼应 Never-hide-truth。
- 外溢内容按需二次请求（`GET .../io?part=output_full`），服务端校验 digest 后返回。

### 2.3 Studio 交互

`runtime-node-drawer.js` 扩展为四区：

1. **Input** — 状态映射后的输入 JSON，折叠树展示；`not_captured` 显示诚实文案。
2. **Output** — 内联预览（≤32KB 直接渲染）+ 外溢条目（显示大小与 digest，点击取全文）。
3. **Contract** — 契约满足徽标（绿/红/灰=未定义），失败时列出 `validation_errors`（来自 `assertContractValue` 的 Ajv 错误，截断 8 条与现有一致）。
4. **Events** — 该节点的 `AgentRunEventRecord` 时间线（复用现有事件流）。

### 2.4 测试

- 单元：I/O 派生逻辑（available/spilled/not_captured 三态）、digest 校验失败拒绝、脱敏字段不出现在响应。
- 集成：跑一个含契约失败节点的 run，验证 `contract.satisfied=false` + `validation_errors` 透出。
- 回归：652 测试基线全绿。

---

## 3. GE-2 — 条件边一等公民化 + 路由决策入审计

参照：Temporal event history / LangGraph 条件边。原则：**模型已有条件边，本项补"求值结果落盘"这一环。**

### 3.1 新事件类型：`edge_route_decision`

`types.ts` 的 `AgentRunEventType` 增加 `"edge_route_decision"`，载荷：

```json
{
  "event_type": "edge_route_decision",
  "edge": { "from_node_id": "n1", "to_node_id": "n3" },
  "condition": { "path": "state.review.approved", "operator": "equals", "value": true },
  "evaluated_value": true,
  "decision": "taken | skipped | blocked",
  "reason": "condition satisfied | condition not met | join policy all: 2/3 upstream finished",
  "decided_by": "deterministic"
}
```

关键约束：

- `decided_by: "deterministic"`——本版所有路由求值都是确定性代码路径（对照 Hermes 的 DB 守卫哲学：路由不靠 LLM 判断）。未来若引入 LLM 路由，该字段填 `"llm"` 且必须附 prompt/response 证据引用。
- `evaluated_value` 过 Evidence 脱敏管线（复用 `redactValue()`），状态值可能含敏感信息。
- 写事件走 `agent-run-event-store.ts` 现有幂等 + 顺序落盘机制；**进哈希链审计**（挂 `audit-store.ts` 现有链），保证"分支决策不可抵赖"。

### 3.2 求值点

`agent-dag-runner.ts` 中每条出边求值处（条件边 `AgentDagCondition` 判定 + join 策略 `all/any/quorum` 判定）统一收口为一个 `evaluateEdgeRoute()` 纯函数，返回决策对象并落事件。收口为纯函数的好处：可单测、可被 Replay 归约器重放（路由决策是事件而非重新求值，回放确定性增强）。

### 3.3 Studio 呈现

- 边点击 → 路由决策弹层："**走了这条分支**，因为 `state.review.approved = true` 满足 `equals true`（判定值已脱敏）"。未走：`"未走这条分支 — 条件未满足"`。
- `edgeTone()` 五态改用真实裁决驱动：`taken→satisfied`、`skipped→skipped`、join 未齐→`pending`/`blocked`。
- 静态条件标签（现有 `edgeConditionLabel()`）降级为无裁决数据时的兜底。

### 3.4 测试

- 单元：`evaluateEdgeRoute()` 全操作符 × taken/skipped/blocked；含敏感路径的 `evaluated_value` 脱敏。
- 集成：含 condition 节点 + quorum join 的 run，断言事件序列完整且入审计链；断链检测测试同步更新。
- 回放：用事件流重放 run，断言路由决策来自事件而非重新求值。

---

## 4. GE-3 — Grid 矩阵监控视图

参照：Airflow Grid（行=任务、列=run、状态色、点击直达日志）。原则：**监控默认面换成矩阵，连线图退为"看结构"时的第二视图。**

### 4.1 视图模型

新增 `apps/studio/src/runtime-grid-model.js`：

```
行：DAG 节点（按拓扑序，复用 dag-layout.js 的排序）
列：该节点的运行实例（node_runs：首次 + 重试 + Replay 各成一列，按时间序）
单元格：{ status, tone(复用 lifecycleStatusTone), duration_ms, 质量标签(若有), cost(未知即 null) }
行首：节点名 + kind 徽标 + 成功率汇总
列头：attempt #n + 触发来源（initial | retry | replay | patch）
```

数据来源全部现有：`agent-orchestration-store.ts`（DAG 结构）+ `agent-run-event-store.ts`（运行实例）+ usage 聚合口径复用 `buildUsageSummary()`。

### 4.2 交互

- 单元格点击 → 打开 GE-1 的节点抽屉（定位到该次实例）——Grid 与抽屉构成完整调试闭环。
- 行点击 → 连线图高亮该节点（两视图联动，不是二选一）。
- 默认只显示最近 N=20 列，更早的折叠为"… +k earlier runs"。

### 4.3 默认视图策略

Studio 运行页默认 Grid；连线图通过视图切换进入。**一次只改 Studio 的默认，不动 Desktop 主面**（Desktop 人本面维持 Task/Decision/Result 契约，Grid 属于 Studio 工具面）。

### 4.4 测试

- 单元：列生成（initial/retry/replay/patch 归因）、20 列折叠、成本未知=null 渲染。
- 集成：含 2 次重试 + 1 次 Replay 的 run，断言列序与归因正确。

---

## 5. 实施拆解（建议里程碑）

| 里程碑 | 内容 | 依赖 | 预估 |
|---|---|---|---|
| M-a | GE-2 协议层：`edge_route_decision` 事件 + `evaluateEdgeRoute()` 收口 + 审计链 | 无 | 中 |
| M-b | GE-1 协议层：I/O 读取 API + 三态/脱敏/digest | 无（与 M-a 并行） | 中 |
| M-c | GE-1 Studio：节点抽屉四区 | M-b | 小 |
| M-d | GE-2 Studio：边决策弹层 + edgeTone 真实数据 | M-a | 小 |
| M-e | GE-3：runtime-grid-model + Grid 视图 + 抽屉联动 | M-c | 中 |

M-a 与 M-b 可并行；全部完成后 Studio 具备"Grid 总览 → 单元格 → 节点抽屉 I/O/契约 → 边为什么走/没走"的完整调试闭环。

## 6. 风险与开放问题（请评审重点挑战）

1. **I/O 派生的完整性**：节点输入目前能否从事件流完整重建？若 runner 只持久化了状态映射结果而没存原始输入快照，`not_captured` 会频繁出现——可能需要 M-b 先补一个"节点启动时输入快照"事件（小改 runner，属于记录层）。请评审确认这条是否成立。
2. **路由事件量级**：fanout 场景边数量爆炸，每边一事件是否会撑大事件流？是否需要聚合事件（一次判定、多边一事件）？
3. **Grid 列归因**：`dag-patch-store.ts` 运行时改图后，新旧结构节点如何对齐到同一行？（patch 后新增节点在历史列显示"—"是否足够？）
4. **词汇边界**：Studio 是否算"人本面"？本设计假设 Studio 是工具面可用技术词汇，若产品定位 Studio 也面向非技术用户，GE-1/GE-2 的文案需再翻译一层。
5. **审计链写入放大**：路由事件入哈希链意味着高频写入进链，对 JSON 文件后端（`storage-backend.ts`）的写放大是否可接受？是否需要链上只存批量摘要、明细存事件流？
