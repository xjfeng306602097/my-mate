# 76 — Graph Engineering 设计 v2（P0–P6 路线图 · 已并入审核原则）

日期：2026-07-28
状态：v2 基线；P0–P5 已于 2026-07-28 落地；P6 已切换新写入至 AgentDag，旧 RuntimeEngine/Run 仅保留只读兼容，处于 30 天遥测观察期
前序：`docs/75-graph-engineering-design-v1.md`（v1，保留作对照）、`tmp/research/06-graph-engineering.md`（竞品调研）

---

## 0. v2 相对 v1 的决策变更（先说清楚改了什么）

| # | v1 的决策 | v2 的决策（审核原则） | 取舍说明 |
|---|---|---|---|
| 1 | 不做画布式图编辑器（非目标） | **Design Graph 可编辑（Workflow Builder 全屏画布），Runtime Graph 只读** | 调研的反对意见针对"运行时图双向编辑"；审核原则用 Design/Runtime 分离化解——运行时图仍只读，事实源仍只有一份。接受为产品决策。 |
| 2 | Grid 作为 Studio 默认监控面 | **Grid 只用于同一 Workflow 的跨 Run 对比**，不做任何场景的默认页；Task 默认视图以交付结果（Result/Artifact/新鲜度）为核心 | 更符合 my-mate 人本面契约；Airflow Grid 经验被收敛到"历史比较"这一它最擅长的场景。 |
| 3 | 路由每边一个 `edge_route_decision` 事件 | **`route.evaluated` 一次记录所有候选边** | 直接回答 v1 开放问题 #2（fanout 边数爆炸），聚合事件避免事件流膨胀。 |
| 4 | 路由事件进哈希链审计 | **Edge 明细不写 Workspace Security Audit Chain**（明确不做清单） | 回答 v1 开放问题 #5（写放大）：链上只保留 run/节点级摘要，路由明细留在 OrchestrationEventStream。 |
| 5 | 范围限定"记录与呈现层"，执行层零改动 | **P0 统一图协议与运行时**：AgentDag 为唯一编排事实源，旧 RuntimeEngine 语义迁入后退役 | 范围显著扩大。v1 的保守 scope 被否决——双真相源的长期成本高于迁移成本。 |

v1 中被审核**确认保留**的设计：节点输入快照事件（`node.input.captured`，副作用前冻结）、外溢 Digest 不匹配拒绝展示、`Not captured` 诚实态、密钥不出 API/UI、节点抽屉四区（Input/Output/Contract/Evidence）。

---

## 1. 核心原则（固定，后续设计不得违反）

1. **AgentDag 是唯一编排事实源**。
2. Design Graph 可编辑，Runtime Graph 只读。
3. RuntimeEngine 已有的优秀语义迁入 AgentDag，不维持两个真相源。
4. `AgentRunEvent`、`ConversationEvent`、`WorkerEvidence` 都是 **OrchestrationEvent** 的关联子流。
5. 循环是显式受控结构，不开放任意回边。
6. 技术 ID、AST、Raw JSON、Digest 只出现在 Studio 的 Advanced 区；Studio 仍是人本界面。

## 2. 现状映射（已读码确认的事实基础）

### 2.1 双运行时现状（P0/P6 的对象）

- **旧 RuntimeEngine**：`services/control-plane/src/runtime/runtime-engine.ts`（2,102 行），配套 `edge-condition.js`（结构化边条件，docs/33）、`dynamic-fanout.js`、`human-gate-store.js`、`node-run-store.ts`、`run-plan-store.ts`、`run-store.ts`、`runtime-recovery.ts`。
- **新 AgentDag**：`orchestration-protocol.ts`（节点 kind 齐备：start/end/human_gate/condition/fanout/combine/agent_task/reviewer；`AgentDagCondition` 5 操作符；join all/any/quorum；state mapping 3 种 reducer）+ `agent-dag-runner.ts`（1,596 行）+ `dag-patch-store.ts` / `dag-proposal-store.ts`（运行时改图）。

### 2.2 事件与证据底座（P1 的对象）

- `agent-run-event-store.ts`：顺序 JSON + 游标 + 幂等（新事件流挂这套机制）。
- `evidence-normalizer.ts`：四家 Provider 归一化、脱敏、32KB 内联/外溢 + sha256 digest（P1 的 I/O 捕获直接复用）。

### 2.3 Studio（P4/P5 的对象）

- 现有：`runtime-graph-view.js`、`runtime-graph-model.js`（edgeTone 五态已备）、`runtime-node-drawer.js`、`graph-editor-model.js`、`authoring-graph-interaction-model.js`、`dag-layout.js`、`lifecycle-status-model.js`（统一色调）。

---

## 3. P0 — 统一图协议和运行时（立即开始）

实现状态：**已完成 P0 协议与路由主闭环**。`DagDefinition.edges[]` 与 `AgentDag.edges[]` 现为一等结构；Workflow 编译保留 Port、Condition、Label 与稳定 Edge ID；`agent-dag-event-store.ts` 以 DAG Run 为分区持久化聚合 `route.evaluated` 事件；旧的 dependency-only AgentDag 保留兼容调度。旧 RuntimeEngine 尚未删除，需等 P6 对拍观察窗口结束后收口。

P0 的兼容边界：只有当显式入边完整覆盖节点依赖时，Runner 才使用路由事件调度；动态 Fanout 新增的隐式依赖继续使用旧依赖语义，避免半迁移图产生提前执行。路由幂等键绑定 `source_node_id + execution_generation + terminal_status`，不会因下游推进全局 `state_revision` 而重复判定。

### 3.1 一等 AgentDagEdge

```json
{
  "edge_id": "e_...",
  "from_node_id": "...", "from_port": "out",
  "to_node_id": "...", "to_port": "in",
  "label": "on_failure",
  "condition": { "path": "...", "operator": "...", "value": "..." },
  "priority": 0
}
```

落点：`types.ts` 的 `DagDefinition` 增加 `edges[]`；现有隐式边（依赖数组）在编译期迁移为显式 edge 记录。`from_port/to_port` 为 P2 的 ForEach/Branch 结构化端口预留，本阶段默认 `out/in`。

### 3.2 从 RuntimeEngine 迁入的能力清单

| 能力 | 旧位置 | 迁入目标 |
|---|---|---|
| Port 匹配、Condition AST、Branch 选择 | `runtime/edge-condition.js` | `orchestration-protocol.ts` 编译期 + `agent-dag-runner.ts` 求值期 |
| 未选分支置 skipped | runtime-engine 内部 | runner 状态机 + `route.evaluated` 事件 |
| all/any/quorum Join | 两边各自有一份 | 以 AgentDag 版为准，对齐语义差异 |
| Failure Route | runtime-engine | 显式 edge（`label: on_failure`），不做隐式回退 |
| 路由原因 | 旧 routing decision | `route.evaluated` 事件载荷 |
| 幂等恢复 | `runtime-recovery.ts` | 对齐 `agent-run-event-store` 幂等键机制 |

### 3.3 统一身份（贯穿全栈的六元组）

```
workflow_id · definition_revision · definition_node_id · dag_run_id · node_instance_id · attempt_id   (+ agent_run_id 关联)
```

落点：`types.ts` 统一命名；旧 `run_id/node_run_id` 建立别名映射层，API 双写过渡，UI 只显示新名。

### 3.4 DAG Lease

多实例竞争时只允许一个 Runner 持有 Lease——落点：已有 `agent-dag-lease-store.ts`，P0 补齐 fencing token（每次写事件携带 lease 代际，代际不符拒绝写），防止 lease 过期后的僵尸写。

### 3.5 验收（照原则原文，测试归属）

- True/False 分支只执行正确路径；Port、Condition 编译前后不丢失（编译快照比对测试）。
- 重启后路由结果不变（重启恢复冒烟扩展路由断言）。
- 重复事件不重复激活节点（幂等键重放测试）。
- 旧 RuntimeEngine 与 AgentDag 对同一流程得到相同结果（**对拍测试**：固定流程双跑 diff，P6 删除旧链路前的准出条件）。
- Lease 竞争测试：双 runner 抢同一 DAG，仅一个写入成功。

---

## 4. P1 — 统一事件与节点 Evidence

### 4.1 DAG Run 级 OrchestrationEventStream

事件清单（原则固定）：`node.input.captured / node.started / node.output.captured / route.evaluated / fanout.materialized / node.waiting_human / node.completed / node.failed / checkpoint.saved / runtime.patch.applied / run.completed`

落点：DAG 主流由 `agent-dag-event-store.ts` 独立持久化；`AgentRunEvent`、`ConversationEvent`、`WorkerEvidence` 以可空 `orchestration_event_id` 关联父事件（子流关系，不合并存储）。旧 RuntimeEngine 的 WorkerEvidence 在 P6 退役前保持兼容可空。

### 4.2 关键语义

- **`route.evaluated` 一次记录所有候选边**：载荷为候选边数组 `[{edge_id, condition, evaluated_value, decision: taken|skipped|blocked, reason}]`，`decided_by: deterministic`（LLM 路由未来若引入，必须附证据引用）。
- **`node.input.captured` 必须在副作用发生前冻结**；大内容外溢（复用 `.my-mate/evidence/` 机制），事件保存 digest、大小、脱敏状态、状态版本。
- **Edge 明细不进 Security Audit Chain**；链上只挂 run 级摘要（事件流头尾 digest）。

### 4.3 统一 NodeExecutionEvidenceView

实际输入 / Agent·Provider·Model 快照 / Memory·Context 引用 / Tool Command / Conversation / 输出与 Artifact / Contract 校验（复用 `dag-state-contract.ts`）/ Attempts / 路由理由 / Token·成本·时间。

已落地读取 API：`GET /api/agent-dags/:dagId/nodes/:nodeId/evidence`。DAG 时间线同时提供 `GET /api/agent-dags/:dagId/events` 与支持 `after_sequence` / `Last-Event-ID` 的 SSE 接口 `GET /api/agent-dags/:dagId/events/stream`。

### 4.4 P1 落地验收（2026-07-28）

- 节点输入在 `node.started` 前冻结，输出在完成/失败状态前冻结；失败 attempt 与 Human Gate 拒绝同样保存输出 Evidence。
- 32KB 以上内容外置，读取时校验 SHA-256 和大小；篡改内容返回 `corrupt`，未运行节点返回 `not_captured`。
- `NodeExecutionEvidenceView.attempt_evidence[]` 保留每代 execution generation 的独立输入、输出、AgentRun 与父事件引用。
- `runtime.patch.applied` 已进入 AgentDag 主时间线；路由、fanout、checkpoint、Human Gate 和 run terminal 事件使用同一 sequence。
- P1 专项回归 54 项通过；Control Plane 全量回归 515 passed / 1 skipped / 0 failed；仓库级 `npm run check` 通过。

### 4.4 验收（原则原文）

重启后可见真实 I/O；未捕获显示 `Not captured`；密钥不出 API/UI；外溢 digest 不匹配拒绝展示；Control Node 与 Agent Node 进同一时间线。

---

## 5. P2 — 受控 Agent 循环

### 5.1 显式控制结构（节点 kind 扩展）

`ForEach / Branch / Join / ReviewLoop / RepeatUntil / Wait / HumanGate / Subworkflow`

关键不变式：**底层每轮生成新的 Node Instance / Attempt，AgentDag 调度层面依然无环**——循环是"控制器节点按轮次物化子实例"，不是回边。

### 5.2 循环强制配置（缺一不可）

最大轮数 / 最大 Token / 最大成本 / 最大运行时间 / 最大工具调用次数 / 并发 / 无进展检测 / 重复工具调用检测 / Side-effect 幂等策略 / 超限后的 Inbox 决策（接现有 `approval-store.ts` + Inbox 契约）。

### 5.3 四个必须区分的概念（进协议枚举）

| 概念 | 语义 |
|---|---|
| Retry | 相同输入，处理瞬时失败 |
| Revision | 带新反馈重新工作（ReviewLoop rejected → Revise） |
| Replay | 从事件重建或恢复 |
| Fork | 从 Checkpoint 创建新时间线 |

落点：`node_instance` 记录 `origin: initial|retry|revision|replay|fork`；Grid/Attempts UI 的归因直接用此字段（v1 GE-3 的列归因问题由此解决）。

### 5.4 红线

不允许任意无治理循环；循环超限必须升级 Inbox，绝不静默继续。

### 5.5 P2 实现验收

已落地 `AgentDagLoopConfig`、`execution_origin`、Attempt Evidence、循环预算与熔断、幂等副作用校验、Inbox 超限决策，以及 `dag_propose` 的循环协议入口。每轮仍创建新的 AgentRun，`AgentDag` 依旧拒绝结构回边。专项回归覆盖完成条件、Revision、Continue、Accept Partial、Stop、无进展、重复工具调用和失败关闭。

---

## 6. P3 — Checkpoint 与人工干预

在现有 Approval/Inbox 上增加：暂停时查看完整状态 → 修改允许编辑的状态字段 → 显示修改前后 Diff → 审批后恢复 → 从任意 Checkpoint Fork → 可更换 Agent/Model/Prompt 后从该点运行。**原始历史不可变。**

修改记录六要素 + 策略：`who / when / before_digest / after_digest / reason / affected_nodes / resume_strategy`——**这部分进审计链**（与 edge 明细不同，人工干预是治理事件）。

落点：`checkpoint.saved` 事件（P1）+ 新 `state-edit-store`；`human_gate` 节点（已有 `auto_resume`）扩展 `editable_paths`。

### 6.1 P3 实现验收（2026-07-28）

- `AgentHumanGateConfig.editable_paths` 是 fail-closed 白名单；未声明白名单的 Gate 不能创建状态编辑。
- `agent-dag-state-edit-store.ts` 持久化 before/after state、SHA-256 digest、changed paths、affected nodes、请求/审核/应用人和恢复策略；提议、应用、拒绝均写入 AgentDag 审计时间线。
- 应用编辑前检查 `expected_state_revision` 和 before digest；成功后递增 state revision，关闭旧的 pending Human Gate，并将受影响节点及下游节点重新排队。
- `resume_strategy=resume|fork|none` 统一由 API 和 Store 执行；`fork` 保留原 DAG 和时间线不变，创建 `parent_dag_id`，复制 Agent binding、节点、边和状态，并重映射 reviewer、review task、parent task 引用。
- HTTP 接口已落地：`GET/POST /api/agent-dags/:dagId/state-edits`、`POST .../:editId/apply`、`POST .../:editId/reject`、`POST /api/agent-dags/:dagId/fork`；重复 Fork 使用幂等键收敛，过期 state revision 返回 409。
- 专项回归覆盖 Store、Runner 和 HTTP API：状态编辑 diff、路径拒绝、Gate 关闭、下游失效、拒绝、revision 冲突、Fork 时间线隔离、引用重映射、API 幂等均通过。

---

## 7. P4 — 重做三类 UI

| 界面 | 内容 | 现有基础 |
|---|---|---|
| Task Workspace（默认） | Conversation / 当前阶段 / 正在工作的 Agent / 下一步 / Decision / Result / 文件变更 | 人本面契约已对齐，补齐"当前阶段/下一步"投影 |
| Workflow Builder（Design Graph） | 可编辑全屏画布、Agent·Skill·Memory 绑定、Branch·Loop·Join·Gate、右侧 Inspector、I/O Contract、Test Step 与 Mock Input、Validate·Save·Publish | `graph-editor-model.js`、`authoring-graph-interaction-model.js` 为基础扩建 |
| Runtime Monitor（Runtime Graph，只读） | Overview / Graph / Timeline / Attempts / Node Drawer（Input·Output·Contract·Evidence） | `runtime-graph-view.js` + v1 已设计的抽屉四区 |

词汇纪律：Studio 是人本界面；技术 ID、AST、Raw JSON、Digest 只进 Advanced 折叠区。

---

## 8. P5 — Grid、Result 与历史比较

- **Grid 定位**：同一 Workflow 的跨 Run 对比，非默认页。行=稳定 Definition Node；列=Dag Run；单元格=Node Instance 最终状态；Attempt 在单元格抽屉内展开（Retry/Revision/Replay/Fork 用 P2 的 origin 归因）。
- **边界情况（原则已拍板）**：Runtime Patch 新增节点在旧 Run 显示 `N/A`；删除节点保留历史行；动态 Fanout 节点折叠到 Controller 行下。
- **Task 默认视图**以交付结果为核心：Result / Artifact / 验收状态 / 来源 Agent / 上游依赖 / 新鲜度 / 版本历史（即调研结论"交付物资产化"的人本面形态，词汇不出现"资产/物化"）。

## 9. P6 — 迁移与删除旧链路（最后做）

1. 旧 Run 只读兼容投影（历史记录不破）。
2. 旧 Edge / Handoff / Routing Decision 转新协议（一次性迁移脚本 + 对拍验证）。
3. 新任务全部进 AgentDag（写路径切换）。
4. 旧路径使用遥测；观察窗口内零新调用后删除旧写路径；保留历史读取器。

## 10. 桌面端终验（原则固定的生产级流程，一步不能少）

创建前端/后端/Tester/Reviewer 四个 Agent → Builder 建开发 Workflow（并行开发、Join、测试、Reviewer、ReviewLoop）→ 发布 → Conversation 发起前后端任务 → 确认 Proposal → 实时看子 Agent Conversation / 命令 / 文件 / I/O / 路由理由 → 模拟测试失败触发 Revision Loop → 模拟断连重启恢复 → Reviewer 通过生成 Result/Artifact → Grid 与第二次 Run 比较。

## 11. 明确不做（锁定）

不引入 Temporal/LangGraph 作第二运行时；不允许任意无治理循环；Edge 明细不写审计链；不新增第三套路由事件格式；不取消 Workflow Builder 可编辑画布；Grid 不做默认页；默认 UI 不暴露协议 JSON。

## 12. 建议实施顺序与依赖

```
P0（协议+运行时统一）── 立即开始，后续一切的地基
 ├─ P1（事件流+Evidence）── P0 身份六元组稳定后
 │   ├─ P4 Runtime Monitor（只读面）── P1 事件流有数据后
 │   └─ P3（Checkpoint/人工干预）── P1 checkpoint.saved 后
 ├─ P2（受控循环）── P0 调度无环不变式落地后
 │   └─ P4 Workflow Builder 的 Loop/Gate 编辑── P2 结构稳定后
 ├─ P5（Grid/Result）── P2 origin 归因字段后
 └─ P6（旧链路删除）── P0 对拍通过 + 遥测观察窗后，永远最后
```

## 13. 仍需后续设计细化的问题（v2 遗留）

1. **对拍测试的覆盖面**：旧 RuntimeEngine 与 AgentDag 语义差异清单（join 边界、failure route 优先级）需逐条枚举，作为 P0 准出。
2. **Lease fencing 的存储层支持**：JSON 文件后端（`storage-backend.ts`）能否保证"代际检查+写入"的原子性，还是需要在控制平面进程内串行化。
3. **ReviewLoop 物化实例的图投影**：循环轮次在 Runtime Graph 上如何呈现（每轮一个实例节点 vs 控制器节点聚合 + 轮次抽屉），P4 设计前需拍板。
4. **状态可编辑字段的白名单机制**：`editable_paths` 按节点 kind 的默认值表，以及编辑后下游失效传播规则。
5. **迁移窗口期的双写一致性**：旧 Edge 转新协议期间，若 run 正在执行中，切换点如何选取（建议只允许 quiesced run 迁移）。
