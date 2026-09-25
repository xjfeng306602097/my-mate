# My Mate 当前架构复评与后续落地建议

> 历史快照：本文之后已有 Worker、DAG 依赖及 Memory 修复。当前状态请读 [当前 Harness 评审](./current-harness-review.md)，不要将本文九项发现全部视为仍未修复。

评审日期：2026-09-15。对象：`C:/project/my-mate` 当前未提交工作区，HEAD `363a6c6c594deb71c8d04a3ef3e9a838d76560fa`。本报告包含 HEAD 之后的实现，不代表已安装或已发布版本。主审停止上一轮实现派工后，安排三位 GPT-6 Astra 分域复核；本轮仅新增评审文档、隔离复现与日志，未实施产品修复。

**结论：My Mate 已具备真正 Agent Harness 的核心组成，架构实现成熟度约 6.9/10；跨入口和生产环境的验证充分度约 6.3/10。可以肯定已超出演示型 Agent 应用，但当前仍不能宣称具有与 Codex、Hermes 等相当的全面可靠性。**

优势集中在显式 DAG、审核返工、版本化结果、子会话、租约 fencing、Memory 治理和扩展权限边界。当前主要问题发生在这些模块连接处：工具失败与任务成功的判定不一致、已有结果绑定被刷新、预算预留与运行记录重复计数、业务审批跨两次事务。继续落地应优先统一这些运行规则。

**评分方法与独立评审**

三个评审分别阅读当前调用链，并运行或核对定向证据；主审交叉核对关键代码、编译、共享测试、历史应用端证据和竞品资料。部分复核接受了主审提出的候选问题，属于分域独立验证，不能称为三次完整盲审。没有运行三个竞品与 My Mate 的同模型、同任务、同硬件基准，因此不提供虚构的竞品生产分数或成功率排名。

| Astra 评审 | 独立实现评分 | 独立证据评分 | 报告 |
|---|---:|---:|---|
| Agent Loop / Runtime | 7.0；Direct 7.5、Worker 6.0 | 6.5 | [Loop 复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-loop-reaudit-final.md) |
| Multiple Agent / DAG | 7.2 | 6.6 | [DAG 复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-dag-reaudit-final.md) |
| Memory / 扩展 | Memory 7.2；Skill/Plugin 8.2 | 6.8 / 7.5 | [Memory 与扩展复核](C:/project/my-mate/docs/reviews/2026-09-15/astra-memory-extensions-reaudit-final.md) |

主审采用统一尺度重新归一：0 无实现；4 主路径可运行；6 有恢复机制和定向测试；8 跨入口、协议及进程组合充分验证；10 还需持续生产数据与可重复比较基准。约有 ±0.5 的判断误差。Memory 与扩展的最终分数比该领域独立分数保守，原因是业务事务仍不完整、部分执行证据来自替代 Docker 的测试 fixture；恢复及产品集成由主审跨域评分。

| 领域 | 权重 | 实现成熟度 | 验证充分度 | 当前判断 |
|---|---:|---:|---:|---|
| Agent Loop / Provider | 25% | 7.0 | 6.5 | Direct 较完整；Worker 完成契约、零预算与最终正文存在缺陷 |
| Multiple Agent | 15% | 7.2 | 6.6 | 委派、子会话、策略继承、并发、取消及续跑真实存在 |
| DAG / Workflow | 20% | 7.2 | 6.6 | 编排治理丰富；输入绑定、压缩读取、预算恢复仍有缺口 |
| Memory | 10% | 7.0 | 6.8 | canonical 读写改善；候选审批业务事务尚未闭合 |
| Skill / Plugin | 10% | 7.5 | 7.0 | 版本、签名、scope、信任边界较完整；真实执行验收不足 |
| 恢复 / 一致性 | 10% | 6.3 | 6.0 | checkpoint、fencing、保守重放已有实现；组合故障仍需验证 |
| 产品集成 / 生产验收 | 10% | 5.5 | 4.0 | 已有部分真实 Desktop 操作证据；最终版本完整矩阵未通过 |
| **加权结果** | **100%** | **6.9** | **6.3** | 工程判断，不是任务完成率或性能测试结果 |

与历史报告的几十分差异不宜当成趋势。本轮重要产物是已复核的问题、撤回的旧判断与具体退出条件。

**当前架构及竞品对照**

```mermaid
flowchart TD
  UI[Studio / Desktop] --> CP[Gateway / Control Plane]
  CP --> Turn[Conversation Turn：lease / cancel / checkpoint]
  CP --> Proposal[Proposal / confirmation]
  Proposal --> DAG[DAG：frontier / concurrency / review / rework]
  DAG --> Child[Child Session / Agent binding]
  Child --> Turn
  Turn --> Direct[Direct Provider loop]
  Turn --> Worker[Worker dispatcher / Hub / native harness]
  Direct --> Result[Messages / results / action evidence]
  Worker --> Result
  Result --> DAG
  Result --> Projection[Task / timeline projection]
  Projection --> UI
  Ext[Memory / Skill / Plugin / effective policy] --> Turn
```

交互会话与 DAG 子会话已经复用 `streamSessionConversationTurn` 的外壳，但内部仍有 Direct 流式、Direct 非流式和原生 Worker 三类执行路径。默认 DAG boundary 仍为 `control-plane-in-process`；Worker 必须显式选择。因此 Worker 缺陷不应被描述成每个普通会话都会发生。

| 对照领域 | Codex：本轮所读官方机制 | Hermes：本轮所读官方机制 | DeepSeek Harness：本地源码/文档 | My Mate 的位置及借鉴方向 |
|---|---|---|---|---|
| Loop 与终态 | Thread / Turn / Item；start、steer、interrupt、resume；终态携带 status | 多入口共享 AIAgent；统一 Provider resolver、工具调度、重试、压缩与持久化 | turn/step/tool 事件；请求从 Session log 重建，并校验重建不变量 | 组成齐全；需要同一完成判定跨 Direct/Worker 生效 |
| 多 Agent | 并行委派、后续指令、等待与关闭；沙盒继承 | 委派工具与共享 Agent 核心 | 可替换 subagent provider；能力不匹配在启动前拒绝 | 原生 DAG 委派与治理是实质能力；能力声明应有可执行一致性验证 |
| DAG / review | 所读资料没有证明与 My Mate 等价的严格 DAG/rework 协议 | 所读架构重点是共享核心、委派及后台任务 | 核心重点是可组合能力与 Session 真相 | 显式 DAG 是值得保留的产品特色；有节点图不足以证明恢复正确 |
| 恢复与上下文 | thread resume/fork、逐项事件与明确 interrupted | SQLite / FTS5、Session lineage、压缩与取消 | append-only log、request/header、可重建模型历史 | 固定结果版本、保留完整正文、动作结果与 checkpoint 一致是优先项 |
| Memory / 扩展 | Skills、MCP、配置和审批；本轮不足以审计内部长期 Memory | Memory provider / Context engine 分别单选；tools/hooks/commands 注册 | service/provider/consumer 分层，生命周期内组合能力 | 治理已较丰富；应先补业务原子性、真实召回指标与运行时兼容矩阵 |

DeepSeek 本地 README 明确标注 **developer preview**；Codex App Server 文档也对部分 transport/API 标注实验性。不能把三者整体都当成已经证明无缺陷的生产标杆，也不能依据文档未展示某功能就断言其不存在。

**当前确认的九项问题**

以下 A 编号是本次评审编号，与历史 P1-1～P1-4 工作包不同。P1 表示会破坏结果、预算或事实正确性；P2 表示受条件影响的恢复、数据完整性、效率或度量缺陷。本轮没有确认需要标成 P0 的问题。

| 编号 | 优先级 | 问题与触发条件 | 证据与影响 |
|---|---|---|---|
| A1 | P1 | Worker 将 `maxToolRounds: 0` 经 `|| null` 编码成无限预算 | [envelope](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:259)。隔离 dispatcher 确认丢失 0；可能跳过有限预算能力检查，未实际调用外部工具 |
| A2 | P1 | Worker 工具写入失败后，只要模型正常终止并有输出，仍保存 `satisfied/completed` | [实时终态](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:735)、[恢复](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:468)。复现 `is_error=true` 后失败动作为空；恢复路径还将所有结果 ID 标为成功 |
| A3 | P2 | Worker 用 2,000 字符 handoff 摘要保存最终会话正文 | [摘要生成](C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:107)、[正文消费](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:723)。实时流包含尾部标记，持久化正文丢失；完整文件仍存在不等于会话历史完整 |
| A4 | P1 | 普通依赖启动时重算已有 pin 的 digest/revision 等字段，覆盖原绑定后再校验 | [绑定入口](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1820)。同一 result 与已有 pin 不匹配时，完整 runner 仍 dispatch 一次并 completed；Reviewer 专用绑定路径已修复，不能混同 |
| A5 | P2 | 大结果压缩生成 `agent-dependency-result:` 引用，但没有 resolver/工具供下游读取 | [引用构造](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1607)。全树检索只有生成端；marker 再缩小时还会丢 digest/ref。大小受控，但被裁剪内容对消费者不可取回 |
| A6 | P2 | 紧预算时同一 AgentRun 同时计入 used 和 active reservation | [预算准入](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:171)、[启动计数](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3996)。SQLite 顺序复现：总 runs=2，第一节点启动后第二独立节点被拒，合法并发退化；未声称超支 |
| A7 | P2 | reserve 提交后、execution generation 保存前崩溃，新 owner 使用同幂等键无法恢复 | [旧预留检查](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:137)、[键生成](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2962)。store 复现 TTL 到期后仍 owner conflict；精确窗口进程 kill 尚未实测 |
| A8 | P1 | Memory 候选审批先提交事实，再检查备注并提交候选，失败补偿未撤回 canonical create | [审批](C:/project/my-mate/services/control-plane/src/memory-store.ts:699)。合法 candidate + 501 字符备注返回错误，数据库仍留下 active Memory，candidate 仍 pending，且无 candidate_approved 事件 |
| A9 | P2 | Memory 过期泄漏率的分子、分母只在同一分支递增，结果只能 0 或 1 | [evaluator](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:35)。1/10 条过期得到 1；默认零容忍仍能拦截，但非零阈值及百分比趋势失真 |

这些问题具有不同复现深度：A2/A4/A8 已经过当前 dispatcher/runner/store 业务链；A6/A7 是真实 SQLite store 与调用顺序证据；A5 是源码能力缺口；本轮没有把它们统一包装为生产应用端复现。

**上一轮哪些修复有效**

- 原生 failed/interrupted/incomplete 的终态归一、禁止失败 handoff，以及副作用证据和保守重放已有实现。A2 是“模型正常结束但必需操作失败”的另一层完成判定。
- 不支持 pre-tool admission 的有界 native Worker 当前会在派发前明确拒绝；没有自动转 Direct。旧 [Direct/Worker evidence](C:/project/my-mate/docs/evidence/direct-worker-recovery-20260915.md) 中“bounded Codex 自动路由 Direct”的描述已不符合当前代码。
- Reviewer 绑定和写回前再次校验指定 result；返工会失效受影响的 binding。不能继续重复旧的“所有 Reviewer 都按 latest 写回”判断。
- DAG 完成时已判断是否仍有剩余工作；不能再把旧“刚好耗尽预算也 waiting_human”当当前缺陷。A6 是新增预留与已用计数衔接问题。
- Memory canonical reader、过期/跨进程指纹重验、单次事实/版本/来源/事件事务已得到当前回归支持。A8 是更上层的候选审批业务事务。
- 当前签名身份入口缺失 secret 会拒绝；当前 Control Plane 类型检查通过。
- 既有打包 Desktop A/B 测试已证明后台完成不会抢走新任务草稿；不能继续复述更早的失败日志当最新结果。

**尚未证明的能力与架构优化**

Memory evaluator 目前只在一个使用手填 expected/retrieved IDs 的测试中调用，尚未形成真实检索质量门禁；Session funnel 仅统计当前 Session，A 创建、B 召回的复用不在 A 的局部投影中。这是验收/观测范围缺口，不能据此声称跨会话召回失效。

检索缓存现在每次计算 canonical 指纹来保证有效性，索引访问还可能扫描 journal；这在当前阶段是明确的正确性选择。需要先测数据量、P95 延迟和 CPU，再决定增量版本水位，不能为了性能重新跳过权限或过期检查。

Direct/Worker、DAG 和 UI 拥有多个状态投影。应明确每个字段的权威来源：模型终止原因、实际动作结果、任务完成判定、最终正文、依赖身份及预算消耗分别由谁写入；投影只能反映这些事实。先复用既有完成契约和事务入口，并以同一行为矩阵验证各执行路径，再逐步抽离庞大文件。文件行数本身不构成重写理由。

父子 DAG 的预算、跨 Provider 限流和公平调度仍需要明确用户可见语义与压力数据。当前 per-DAG 控制不能自动被解释为整棵任务树的成本保证。已有 circuit breaker、HTTP 指标及 CI 应继续复用，后续补任务队列等待、运行时恢复、重复副作用与成本指标即可。

**建议后续落地顺序与责任边界**

| 顺序 / 工作包 | 覆盖 | 最小实现方向 | 必须达到的退出条件 |
|---|---|---|---|
| 1. Worker 执行与完成事实 | A1–A3 | 保留 0；收集真实成功/失败/未配对动作并复用完成判定；正文与摘要分开存取 | Direct/Worker 同 fixture：失败后不能假成功，成功重试可完成；零工具不能执行；长答案尾部在刷新/恢复后保留 |
| 2. DAG 依赖身份与大结果读取 | A4–A5 | 原 binding 先验后用；为持久 result 增加有权限与 digest 校验的字段分页读取；只给短引用 | 错 pin 在 dispatch 前阻断且不被覆盖；下游能通过公开工具读取最后一页，Unicode/错误 digest/跨 workspace 均覆盖 |
| 3. DAG 预算事务与恢复 | A6–A7 | generation claim、reservation 与 consumed 的转换有明确事务边界；区分未派发与已派发预留 | relational-primary 完整 runner 双节点屏障能同时 started；第三个被拒；reserve 后崩溃换 owner 只执行一次且可结束 |
| 4. Memory 审批与真实评估 | A8–A9、质量证据缺口 | 校验前移；records+candidates+events 同事务和条件更新；真实检索结果接 evaluator | create/update/delete 审批失败均整体回滚，重试无重复；泄漏率 0/10、1/10、10/10 正确；跨 Session 固定语料验收 |
| 5. 最终版本应用端与故障验收 | 所有工作包 | 固定 runtime/源码/安装包 hash，复用现有 Desktop 和 Worker 测试入口 | 下面矩阵全部有可复核证据，失败不能以子模块测试通过替代 |

下一阶段可交由不同 GPT-5.6 Terra 执行：Worker 包、Memory 包可与 DAG 包并行；工作包 2、3 都修改 runner，应由一个 owner 顺序整合或隔离提交后依次合入。主审负责统一跨模块规则、审查差异及最终验收。**本轮交付的是评审和实施方案，尚未启动上述修复。**

**验收证据和仍未完成的应用端矩阵**

| 当前证据 | 结果 | 能证明什么 / 不能证明什么 |
|---|---|---|
| [Control Plane 类型检查](C:/project/my-mate/tmp/review-current-control-plane-check.log) | exit 0 | 当前 TS 类型检查通过；不是所有 workspace 全量 CI |
| [DAG 定向测试](C:/project/my-mate/tmp/review-current/astra-dag-targeted.log) | 127/127 | orchestration 111、lease 13、budget 3；多数为 file-json fixture，不能外推 relational-primary 组合场景 |
| [Memory / 扩展测试](C:/project/my-mate/tmp/review-current-memory-extensions-elevated.log) | 30/30 | 包含无镜像检索、跨进程变更、有效期、事务回滚、策略/版本/脚本 scope；Docker 用例含替代执行器 |
| [Worker conversation](C:/project/my-mate/tmp/review-current/astra-loop/current-worker-conversation.log) | 19/19 | 现有业务断言，以独立数据根与当前 TS 转译加载执行；没有真实 native Provider |
| [Loop 缺陷复现](C:/project/my-mate/tmp/review-current/astra-loop/repro-transpile.log) | 3 个缺陷断言成立 | “通过”表示错误行为存在，不是修复验收 |
| [DAG 最终复现](C:/project/my-mate/tmp/review-current/astra-final-repros.log) | 3 个预期行为断言失败 | 只有已修正 fixture 的结果；确认 pin、重复计数与 takeover 问题 |
| [Memory 缺陷复现](C:/project/my-mate/tmp/review-current/astra-memory-approval-repro.log) | 2 个错误行为确认 | 输出转录自成功隔离 probe；审批残留与比率失真 |
| [既有 Desktop A/B](C:/project/my-mate/tmp/desktop-harness-acceptance/draft-regression-result.json) | passed | 同日隔离打包应用真实交互、两任务 completed、草稿保留；不是本轮重跑，也不是最终源码包的全矩阵 |
| [既有 Desktop resilience](C:/project/my-mate/output/desktop-conversation-resilience-e2e/2026-09-15T12-43-24-557Z/evidence.json) | 未通过完整场景 | 发起慢请求、断线重连、刷新通过；未找到重启按钮，重启阶段未执行。既不是重启成功，也不能据此断言恢复机制失败 |

本轮部分测试因 Windows 沙盒阻止子进程而首次出现 EPERM；使用获准的隔离测试执行或无子进程转译后完成。该环境限制未算为产品缺陷。没有调用真实用户 Provider、改变 Provider 配置、重启用户应用或运行全量生产 E2E。

下一次生产门禁至少覆盖：实际应用中发送与切任务、workspace 归属与运行指示；自然语言生成并确认 Proposal 后并行执行、汇总、拒绝/返工直到唯一终态；进程在动作完成但回执未确认时重启与并发 Continue；完整长答案刷新恢复；Memory candidate→审批→新任务召回及 Agent/workspace 隔离；Skill 实际容器成功、失败、撤销/版本变化。API 预置 DAG 可以验证执行部分，但不能代替自然语言规划与确认路径；CDP 渲染器操作也不能代替 native 目录选择器的验收。

**本轮对照来源与快照**

1. [Codex App Server 官方文档](https://learn.chatgpt.com/docs/app-server)：本轮实际打开，由 developers.openai.com 重定向。依据 Thread/Turn/Item、终态、resume/fork、协议版本及实验性边界。
2. [Codex Subagents 官方文档](https://learn.chatgpt.com/docs/agent-configuration/subagents)：本轮实际读取，依据并行委派、线程控制与沙盒继承。
3. [Hermes 官方 Architecture](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)：本轮实际读取，依据多入口共享 AIAgent、Provider resolver、Session storage 和扩展生命周期。
4. DeepSeek Harness 本地 [README](C:/Users/shaw3/Downloads/deepseek-harness-master/README.md:11)、[Architecture](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/architecture.md)、[Session](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/subsystems/session.md)、[Subagent](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/subsystems/subagent.md)，并核对 [请求重建不变量](C:/Users/shaw3/Downloads/deepseek-harness-master/packages/core/agent-loop/src/invariant.ts:37) 和 subagent 启动能力检查。该本地目录未核实 commit，不代表远端最新 HEAD，也未跑其全套测试。
5. [源码指纹](C:/project/my-mate/docs/reviews/2026-09-15/reaudit-final-source-snapshot.json) 与 [最终验证清单](C:/project/my-mate/docs/reviews/2026-09-15/reaudit-final-validation.json) 固定本轮证据范围。较早报告中的已失效结论以本报告的逐项说明为准，历史日志保留其原始范围。
