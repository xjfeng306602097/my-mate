# Multi-Agent Collaboration Capability Assessment

日期：2026-08-06  
范围：基于 control-plane AgentDag 实现（Graph Engineering），评估对四种主流多 Agent 协作模式——主从（Hierarchical）、流水线（Pipeline）、评审（Evaluator-Optimizer）、并行（Parallelization）——的支持度

## 0. 结论

四种主流协作模式全部可满足。其中流水线、并行、评审为一等公民级完整实现；主从模式基本完整，仅有两个有意的安全约束（委派为 orchestrator 角色专属、委派深度受限）。

评估对象：`services/control-plane/src/` 下的 AgentDag 类型模型、编译器（orchestration-protocol）与执行器（agent-dag-runner）。所有结论均有代码证据支撑，见各节引用。

| 模式 | 支持度 | 核心机制 | 详见 |
|---|---|---|---|
| 流水线 Pipeline | ✅ 完整 | 顺序边 + State Mapping + 节点契约 | §2 |
| 并行 Parallel | ✅ 完整 | fanout/foreach + join(all/any/quorum) + 真实并发 + 限流 | §3 |
| 评审 Evaluator | ✅ 完整 | reviewer 节点 + verdict 契约 + rework 闭环 + require_reviewer 门禁 | §4 |
| 主从 Hierarchical | ✅ 基本完整 | orchestrator 运行时动态委派 + 子 DAG 层级追踪 + 限深 | §5 |
| 群体讨论 Group Chat | ❌ 不支持 | DAG 无环本质决定，见 §7 | §7 |

## 1. 类型模型总览

Graph Engineering 的表达能力由节点/边类型模型决定。当前模型：

- **节点种类**（orchestration-protocol.ts:713）：`agent_task`、`reviewer`、`human_gate`、`condition`、`fanout`、`combine`、`foreach`、`branch`、`join`、`repeat_until`、`review_loop`、`wait`、`subworkflow`、`end`
- **边模型**（types.ts:2294-2304）：端口连接 + `condition`（条件路由）+ `priority`（路由优先级）
- **Agent 角色**（orchestration-protocol.ts:44）：`orchestrator`、`supervisor`、`worker`、`reviewer`、`specialist`
- **自治级别**（orchestration-protocol.ts:45）：`review_first`、`assisted`、`autopilot`
- **状态传递**（types.ts:2417-2421）：`state_input` / `state_output` 显式映射，reducer 支持 `replace | merge | append`
- **节点契约**（types.ts:4227-4230）：`input_contract`、`output_contract`、`acceptance_criteria`、`verification_steps`
- **运行时修补**：DagPatch 支持受控的运行时图修改（dag-patch-store.ts；types.ts:2970-2988）
- **全局策略**（types.ts:2258-2264）：`max_concurrency`、`max_delegation_depth`、`max_total_agent_runs`、`max_total_tool_rounds`、`max_runtime_seconds`、`require_reviewer`、`cancel_children_on_parent_cancel`

## 2. 流水线（Pipeline）— ✅ 完整

流水线是 DAG 的天然形态，节点间传递不是隐式拼 prompt，而是显式契约：

```mermaid
flowchart LR
  A[agent_task<br/>调研] -->|state_output| B[agent_task<br/>分析]
  B -->|state_output| C[agent_task<br/>成文]
  B -.->|input_contract / output_contract<br/>acceptance_criteria| B
```

证据：

- 顺序边 + 端口模型（types.ts:4238-4248）
- `state_input` / `state_output` 映射与 reducer（types.ts:2417-2421）
- 节点级 `input_contract` / `output_contract`（types.ts:4227-4228），编译期 schema 校验（dag-state-contract.ts）

评估：无缺口。

## 3. 并行（Parallelization）— ✅ 完整

支持静态扇出、动态扇出与三种汇聚策略，且调度层为真实并发执行：

```mermaid
flowchart LR
  F[fanout / foreach] --> W1[worker A]
  F --> W2[worker B]
  F --> W3[worker C]
  W1 --> J[join<br/>all / any / quorum]
  W2 --> J
  W3 --> J
  J --> C[combine<br/>reducer 聚合]
```

证据：

- 静态扇出/汇聚节点：`fanout`、`foreach`、`combine`、`join`（orchestration-protocol.ts:713）
- 动态扇出：`dynamic_fanout` 运行记录，按 item 粒度并发，map-reduce 形态（agent-dag-runner.ts:1320, 1356, 1406, 1439）
- Join 策略：`all | any | quorum`（types.ts:2286），quorum 数值见 types.ts:2584
- 真实并发：调度层对就绪节点批量 `Promise.all`（agent-dag-runner.ts:1724）
- 限流：`policy.max_concurrency` 控制并发上限（agent-dag-runner.ts:1707；types.ts:2258）；动态扇出有独立 `concurrency` 配置（agent-dag-runner.ts:1458）

评估：四种模式中工程化程度最高的一块，无缺口。

## 4. 评审（Evaluator-Optimizer）— ✅ 完整

DAG 无环，评审回路通过"reviewer 节点 + 任务重排队"建模，而非图回边：

```mermaid
flowchart LR
  W[worker<br/>产出] --> R[reviewer<br/>verdict JSON]
  R -->|accepted| D[end]
  R -.->|rejected: rework 重排队<br/>max_auto_rework_rounds ≤ 3| W
```

证据：

- reviewer 为一等角色，输出受强制结构化契约约束：必须返回 `verdict('accepted'|'rejected') + criteria + issues + required_revisions` 纯 JSON（types.ts:2423-2428；agent-reviewer-contract.ts）
- 格式不合规会被打回重试一次，仍不合规则失败（agent-dag-runner.ts:2730-2745；解析见 agent-dag-runner.ts:576-592）
- rework 闭环：rejected 时被审任务携带 review feedback 重新排队，`max_auto_rework_rounds` 上限 3 轮（agent-dag-runner.ts:2304-2380）
- 完成门禁：`policy.require_reviewer` 开启后，全部 reviewer 节点 accepted 才允许 DAG 置为 completed（agent-dag-runner.ts:1759-1760, 1823-1825；types.ts:2263）
- 评审基于持久化证据而非模型自述：注入 `reviewerEvidenceBundle`（Control Plane durable records），prompt 明确"以上游证据为权威"（agent-dag-runner.ts:854, 2627-2631）
- 节点内循环：`review_loop` / `repeat_until` 节点类型，带完整预算护栏——`max_iterations`、`max_tokens`、`max_cost_usd`、`max_runtime_seconds`、`max_tool_rounds`、`no_progress_limit`、`repeated_tool_call_limit`，超限落 Human Gate（types.ts:2472-2485）

评估：不仅"支持"，且附带防死循环、防自评自夸的护栏，严谨度高于多数框架的 evaluator-optimizer 参考实现。唯一形态差异：回路是"新 attempt 重排队"而非图回边，对表达能力无实质影响。

## 5. 主从（Hierarchical / Orchestrator-Worker）— ✅ 基本完整

```mermaid
flowchart TB
  O[orchestrator<br/>持有 delegate_task / dag_create] -->|运行时委派| S1[子 DAG 1<br/>parent_dag_id 追踪]
  O -->|运行时委派| S2[子 DAG 2]
  O -->|静态嵌入| S3[subworkflow 节点]
```

证据：

- 五种角色含 `orchestrator` / `supervisor` / `worker`（orchestration-protocol.ts:44）
- 运行时动态委派：orchestrator 节点执行中可调用 `dag_create`、`dag_add_task`、`dag_run`、`dag_cancel`、`delegate_task`（DELEGATION_TOOLS，agent-dag-runner.ts:51）
- 委派工具仅对 orchestrator 角色且 `task.depth < policy.max_delegation_depth` 时开放（agent-dag-runner.ts:141-142）
- 层级追踪：子 DAG 记录 `parent_dag_id` / `delegation_depth`（types.ts:2613-2614）；子 run 记录 `parent_agent_run_id`（agent-dag-runner.ts:2489）；子会话标记 `subagent: true, hidden_from_task_list`（agent-dag-runner.ts:2552）
- 静态层级：`subworkflow` 节点类型支持编译期嵌入子流程（agent-dag-runner.ts:1034）
- Main Agent 侧委派链路完整：`delegate_task` 工具定义与执行（conversation-tools.ts:521, 1854），prompt 层要求委派必须返回 durable handles，禁止虚构子 Agent 结果（conversation-provider.ts:360-411）

约束（有意设计，非缺陷）：

1. 委派为 orchestrator 角色专属，worker 不能递归再派；
2. 委派深度受 `max_delegation_depth` 硬限制（types.ts:2259）。

评估：满足主从模式全部要素（任务分解、动态分派、结果回收、层级可观测）。若未来需要 worker 级递归分派，放开的是策略开关而非架构改造。

## 6. 与主流框架对照

参照 Anthropic《Building effective agents》的五种工作流模式分类（prompt chaining / routing / parallelization / orchestrator-workers / evaluator-optimizer）：

| 模式（Anthropic 分类） | 本实现对应 | 支持度 |
|---|---|---|
| Prompt chaining | 流水线 §2 | ✅ |
| Routing | `condition` / `branch` 节点 + 边 condition/priority（types.ts:2287-2304） | ✅ |
| Parallelization | §3 | ✅ |
| Orchestrator-workers | 主从 §5 | ✅ |
| Evaluator-optimizer | 评审 §4 | ✅ |

与 LangGraph / CrewAI / AutoGen 的架构层面对照：

| 维度 | 本实现（AgentDag） | LangGraph | CrewAI | AutoGen |
|---|---|---|---|---|
| 图模型 | 有向无环 + 节点内循环 | 有向图（允许环） | 顺序/层级流程模板 | 对话消息流 |
| 循环表达 | rework 重排队 + loop 节点 + 预算护栏 | 图回边 | 有限 | 天然多轮对话 |
| 并行 | 一等节点 + 真实并发 + quorum | 支持 | 有限 | 支持 |
| 层级委派 | 运行时动态子 DAG + 限深 | supervisor 模式 | hierarchical process | 嵌套对话 |
| 持久化/恢复 | durable records、证据束、幂等键 | checkpoint | 弱 | 弱 |
| 治理护栏 | 预算/权限/门禁内建于策略层 | 需自建 | 需自建 | 需自建 |

差异化优势在**治理与可观测性**：预算护栏（types.ts:2472-2485）、权限天花板（`permission_ceiling`）、Human Gate（types.ts:2430-2439）、评审证据束均为框架内建，而非用户自建的样板代码。

## 7. 边界：不在覆盖范围内的模式

**群体讨论 / 辩论式协作（Group Chat / Debate）不支持。** DAG 无环本质决定了无法表达"多个对等 Agent 自由互发消息、轮数不确定、由讨论收敛"的拓扑。当前只能用 `review_loop` 近似"两方往复"。

若未来需要覆盖该模式，有两条路径：

1. 保持 DAG 内核，新增 `debate` 节点类型——内部维护消息循环、对外表现为单节点（与 `review_loop` 同一思路）；
2. 引入会话式运行时作为 DAG 的特殊可执行节点，图引擎只负责编排其进出。

路径 1 与现有 Graph Engineering 哲学（无环图 + 节点内受控循环 + 预算护栏）一致性最高。

## 8. 证据索引

| 主题 | 位置 |
|---|---|
| 角色 / 自治级别 | orchestration-protocol.ts:44-45 |
| 节点种类清单 | orchestration-protocol.ts:713 |
| Join 策略 / 条件算子 | types.ts:2286-2292 |
| 边模型 | types.ts:2294-2304, 4238-4248 |
| State Mapping | types.ts:2417-2421 |
| Reviewer verdict 契约 | types.ts:2423-2428 |
| Human Gate | types.ts:2430-2439 |
| Loop 预算护栏 | types.ts:2472-2485 |
| 全局策略 | types.ts:2258-2264 |
| 层级字段 | types.ts:2613-2614 |
| DagPatch | dag-patch-store.ts; types.ts:2970-2988 |
| 并发执行 / 限流 | agent-dag-runner.ts:1707, 1724 |
| 动态扇出 | agent-dag-runner.ts:1320, 1458 |
| Reviewer 格式强约束 | agent-dag-runner.ts:576-592, 2730-2745 |
| rework 闭环 | agent-dag-runner.ts:2304-2380 |
| require_reviewer 门禁 | agent-dag-runner.ts:1759-1760, 1823-1825 |
| 评审证据束 | agent-dag-runner.ts:854, 2627-2631 |
| 委派工具门控 | agent-dag-runner.ts:51, 141-142 |
| 子 run / 子会话追踪 | agent-dag-runner.ts:2489, 2552 |
| delegate_task 工具 | conversation-tools.ts:521, 1854 |
| 委派 prompt 约束 | conversation-provider.ts:360-411 |
