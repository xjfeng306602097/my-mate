# DAG 能力评估评审组复核结论

日期：2026-08-06  
范围：复核 `docs/109-multi-agent-collaboration-capability-assessment-2026-08-06.md`（下称"109 文档"）关于 AgentDag 对四种主流多 Agent 协作模式支持度的评估结论。  
评审视角：架构、工程、产品、对抗（Devil's Advocate）。  
性质：只读评审 + 代码抽查核实，不代表已完成实机运行验证。

## 1. 总结

109 文档的**方向成立**：AgentDag 的类型模型与执行器确实覆盖了流水线、并行、评审、主从四种模式，且评审组复核后未发现伪造或夸大的机制描述。

但文档在**证据口径**上存在系统性问题：评估只审了实现代码，没有审测试套件，导致结论同时存在"过度声明"和"声明不足"两类偏差——

- **过度声明 2 处**：`subworkflow` 静态层级实为 schema 占位；`quorum` join 已实现但无测试覆盖。
- **声明不足 3 处**：路由（Routing）、人在环（Human-in-the-loop）两种模式实际已实现且有测试，文档未计入支持清单；同时文档未引用已有的 88+ 条 DAG 测试作为证据，自降了结论的可信度。

裁决：109 文档结论**有条件成立**，需按 §5 修正三处后方可作为正式能力基线；在此之上，仍欠一轮真实模型驱动的端到端实测。

## 2. 各方评审意见

### 2.1 架构评审

**是否合理：基本合理，分类框架有偏差。**

- 四种模式的提法对应 Anthropic《Building effective agents》五分法的子集。被裁掉的 Routing 模式在本实现中**实际完整存在**：`condition`/`branch` 节点 + 边级 `condition`/`priority`（types.ts:2287-2304），且有专项测试 `agent-dag-routing.test.ts` 和条件扇出测试（agent-orchestration.test.ts:918）。以"四种"为标题造成了不必要的能力低报。
- Human Gate 是框架一等公民（types.ts:2430-2439；测试 agent-orchestration.test.ts:1120），人在环协作应列为第六种已支持模式，而非散落在各模式的注解里。
- 无环边界判断正确。"受控循环定义 fail-closed、永不允许图回边"有测试背书（agent-dag-controlled-loop.test.ts:273），§7 关于群体讨论不支持的结论成立。

**边界意见**：DAG 内核 + 节点内受控循环的架构自洽；真正的架构边界是**单进程执行**——`Promise.all` 批调度（agent-dag-runner.ts:1724）是进程内并发，不存在跨进程/跨机分布式执行。对 local-first Desktop 形态是合理取舍，但文档应显式声明该边界。

### 2.2 工程评审

**是否合理：机制描述属实，验证状态标注缺失。**

抽查核实结果：

| 109 文档论断 | 核实结果 | 判定 |
|---|---|---|
| 并行：fanout/foreach + join + 真实并发 | 实现属实，动态扇出有专项测试（dynamic-fanout.test.ts:82, 116） | ✅ 成立 |
| 并行：quorum join | 实现存在（agent-dag-runner.ts:443-444, 1020），但全部测试中 `join_quorum` 均为 null，**未见任何 quorum 行为测试** | ⚠️ 实现未验证 |
| 评审：rework 闭环 | 实现属实，且有反馈投影测试（agent-orchestration.test.ts:2886）、rework 反馈注入（agent-dag-runner.ts:2364） | ✅ 成立 |
| 评审：结构化 verdict 强约束 | 有专项测试（agent-orchestration.test.ts:1171, 1220） | ✅ 成立 |
| 主从：运行时动态委派 | 有层级与取消血缘测试（agent-orchestration.test.ts:1577） | ✅ 成立 |
| 主从：`subworkflow` 静态嵌入子流程 | **不成立**。subworkflow 在 schema、编译器、可执行 kind 清单中均有声明，但 runner 中没有任何针对 `kind === "subworkflow"` 的独立执行路径（仅 agent-dag-runner.ts:1034 一处 kind 判断），不会物化子 DAG，实际按 agent_task 处理；测试套件中无 subworkflow 用例 | ❌ schema 占位 |

其他工程事实：

- 循环护栏有完整测试矩阵：repeat_until 不可变版本、超限落 Gate、no-progress 与重复工具调用双保险丝、幂等键强约束（agent-dag-controlled-loop.test.ts:131-273）。
- 预算纪律有测试：按实际工具轮次计费、节点预算熔断不重试（agent-orchestration.test.ts:987-1007）。
- 崩溃恢复有测试：lease 过期接管（agent-orchestration.test.ts:977）、跨 Runner 防重（533）。

工程评审结论：实现的测试覆盖率远超 109 文档的呈现；但 quorum 与 subworkflow 两处必须从"✅"降级。

### 2.3 产品评审

**是否合理：结论对用户可用性成立，但缺少两条产品视角的边界声明。**

- 四种模式能否被用户实际触发，取决于意图路由（conversation-intent-router）和 dag_propose 链路，而不仅是 DAG 内核能力。109 文档评估的是"引擎能做什么"，不是"用户能用到什么"。两层之间存在落差风险：模型生成的提案能否稳定产出合法 fanout/review_loop 拓扑，属于实测才能回答的问题。
- 评审模式的产品形态是"单评审员 + 二元 verdict"。业界同档位产品已在向多评审员投票/评分制演进（本项目自己的 research/qm-20260805 评审流程就是多角色投票制）。当前 `AgentReviewerVerdict` 无分数维度、无多评审员仲裁机制，这是能力边界而非缺陷，但应在路线图中显式决策。
- 主从模式的子 Agent 可观测性依赖 Studio 投影（见 docs/105 §3），109 文档未评估该链路，而它是"用户敢不敢把长任务交出去"的关键。

### 2.4 对抗评审（Devil's Advocate）

**对 109 文档方法论本身的质疑：**

1. **"代码存在 = 能力成立"的推理谬误。** 评审组抽查恰好抓到了反例：subworkflow 声明在 7 个文件中存在，却无执行语义。以此类推，文档中未抽查的论断（如边 `priority` 路由、state reducer 的 merge 语义）应默认标注"声明级"而非"已验证"。
2. **测试存在 ≠ 场景成立。** 全部测试基于受控 Provider。真实模型会不会返回合法 verdict JSON、会不会在 review_loop 里空转烧预算、orchestrator 会不会滥用 dag_create 无限裂变——这些才是压测要回答的问题，109 文档的结论表无法覆盖。
3. **"四种主流模式"的分类本身可被挑战。** 业界并无统一四分法；OpenAI Swarm 的 handoff 模式（运行中控制权转移）、黑板式共享内存协作均不在评估视野内。若竞品以这些模式营销，109 文档会被反向利用。

## 3. 三方一致意见

| 项目 | 最终决策 | 原因 |
|---|---|---|
| 109 文档结论方向 | 成立 | 四种模式机制描述经抽查属实，无伪造 |
| §5 subworkflow 论断 | 必须修正 | schema 占位无执行语义，"静态层级"表述误导 |
| §3 quorum 论断 | 必须标注 | 实现存在但零测试覆盖，降为"已实现未验证" |
| §0 结论表 | 必须加列 | 增加"证据等级"列：已声明 / 已实现 / 已测试 / 已实测 |
| Routing 与 Human-in-loop | 应补入清单 | 均已实现且有测试，当前标题造成能力低报 |
| 实机端到端验证 | 仍是发布门槛 | 测试基于受控 Provider，真实模型行为未验证 |

## 4. 分歧与裁决

### 单进程并发是否为需要声明的边界

- 架构评审：是边界，必须显式声明，避免被解读为分布式调度能力。
- 工程评审：当前形态下无需在能力文档中强调，属于部署形态问题。

裁决：**声明但降级表述**。在 109 文档 §3 加一句"并发为单进程内并发，无跨进程分布"，不展开。

### "四种"还是"六种"模式标题

- 产品评审：改为六种有营销价值，routing 和 human-in-loop 是实际卖点。
- 对抗评审：扩清单会显得在凑数，且 routing 在多数分类中是编排原语而非协作模式。

裁决：**保持四模式主框架，新增 §6.5 "超出四模式的已实现能力"小节**，列 routing 与 human-in-loop，不改标题。

### 多评审员投票机制是否列入欠缺清单

- 产品评审：列入，这是与业界评审模式的显性差距。
- 工程评审：当前 rework + require_reviewer 已够用，投票制是过度设计。

裁决：**列入"能力边界"而非"欠缺"**。注明二元单评审是当前设计决策，多评审员仲裁作为路线图候选项。

## 5. 欠缺清单（按优先级）

| 优先级 | 欠缺项 | 说明 |
|---|---|---|
| P0 | 109 文档三处修正 | subworkflow 降级、quorum 标注、证据等级列 |
| P0 | 真实模型端到端实测 | 四种模式各一条真实 DAG 运行，验证模型层行为（verdict 合规率、循环空转、委派裂变控制） |
| P1 | quorum join 测试补齐 | 实现已存在，补行为测试即可转为"已验证" |
| P1 | subworkflow 语义决策 | 要么实现子 DAG 物化，要么从节点 kind 清单中移除，消除 schema 与执行的偏差 |
| P1 | 意图层 → DAG 层落差评估 | 评估用户自然语言触发四种模式的实际成功率，而非仅引擎能力 |
| P2 | 多评审员仲裁机制 | 路线图候选；含分数维度 verdict |
| P2 | handoff / 黑板式协作的模式立场 | 明确"不支持且不计划"或"以 debate 节点覆盖"，避免竞品对比时被动 |
| P2 | 嵌套 DAG 的 Studio 可观测性评估 | 子 Agent 投影链路已有（docs/105 §3），需验证深层嵌套下的可用性 |

## 6. 证据索引（本次评审新增核实）

| 主题 | 位置 |
|---|---|
| quorum join 实现 | agent-dag-runner.ts:443-444, 1020, 1427-1428 |
| quorum 测试缺失 | 全测试套件 `join_quorum` 均为 null（agent-dag-grid-view.test.ts:29 等） |
| subworkflow 仅声明无执行语义 | agent-dag-runner.ts:1034（唯一引用）；types.ts:4200；orchestration-protocol.ts:332 |
| rework 反馈投影测试 | agent-orchestration.test.ts:2886 |
| 委派层级/取消血缘测试 | agent-orchestration.test.ts:1577 |
| 动态扇出测试 | dynamic-fanout.test.ts:82, 116 |
| 循环护栏测试矩阵 | agent-dag-controlled-loop.test.ts:131-415 |
| 无环 fail-closed 测试 | agent-dag-controlled-loop.test.ts:273 |
| 条件路由测试 | agent-dag-routing.test.ts; agent-orchestration.test.ts:918 |
| Human Gate 测试 | agent-orchestration.test.ts:1120 |
