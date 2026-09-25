# My Mate 当前 Harness 架构评审

基线：2026-09-15；最新复核完成于 2026-09-16（Asia/Shanghai）。对象为 C:/project/my-mate 未提交工作树，HEAD 为 363a6c6c594deb71c8d04a3ef3e9a838d76560fa。包含此前已授权、在本次复核前收束的 Terra 修复；本报告列出的新问题尚未实施。源码评审不等同于已安装产品验收。

**结论：My Mate 已具备同类 Agent Harness 的实质架构，综合实现成熟度约 7.3/10，验证充分度约 6.6/10。目前还不能宣称与 Codex、Hermes、DeepSeek Harness 达到同等可靠性，更不能据此通过生产验收。** 当前确证 1 项 P1、4 项 P2；最优先的问题是 Worker DAG 的控制节点被错误能力检查拦住，以及重启后遗留预算预留无法收束。

显式 DAG、审核返工、结果版本绑定和治理能力值得保留。下一阶段应完善已有状态与执行合同。无需整体重写，也不宜用增加节点种类、插件接口或更多 Agent 数量代替可靠性修复。

本报告替代[上一源码快照的结论](C:/project/my-mate/docs/reviews/2026-09-15/pre-closure-harness-review.md)。[当前源码指纹](C:/project/my-mate/docs/reviews/2026-09-15/closure-review-source.json)及[验证记录](C:/project/my-mate/docs/reviews/2026-09-15/closure-review-validation.json)绑定 20 个关键源码文件，收束后核验全部未变。

**独立审查与评分**

三位 GPT-6 Astra 分别负责 [Agent Loop / Worker](C:/project/my-mate/docs/reviews/2026-09-15/astra-loop-current-closure-review.md)、[Multiple Agent / DAG](C:/project/my-mate/docs/reviews/2026-09-15/astra-dag-current-closure-review.md)、[Memory / Skills / Plugins](C:/project/my-mate/docs/reviews/2026-09-15/astra-memory-current-closure-review.md)。主审核对源码、复现、测试结果和跨域影响。审查员知道历史问题，因此属于独立复核，不是盲审。

评分锚点：4=主路径可运行；6=持久化、恢复和定向故障证据；8=跨入口、协议与进程的充分验证；10=长期生产数据及可复现比较基准。实现分衡量机制与已确认缺陷，验证分衡量证据强度。误差约 ±0.5，不是成功率，也不应把相邻快照的小幅变化解释为质量趋势。P1 阻断项不因平均分较高而降低优先级。

| 领域 | 权重 | 实现 /10 | 验证 /10 | 当前判断 |
|---|---:|---:|---:|---|
| Agent Loop / Provider | 25% | 7.5 | 6.8 | 工具结果与完成判定已共享；新 Worker 缺失网页证据上下文 |
| Multiple Agent | 15% | 7.4 | 6.8 | 子会话、角色、深度、权限及预算继承真实存在；恢复与任务树总预算仍需完善 |
| DAG / Workflow | 20% | 7.3 | 6.8 | 类型化结果、pin、分页与 rework 已有实证；Worker 控制节点门禁和预算接管有缺陷 |
| Memory | 10% | 8.1 | 7.7 | 关系主存的审批、普通 CAS 和真实召回门禁已闭合；规模化质量尚未证明 |
| Skills | 5% | 7.7 | 7.2 | 权限与执行边界较完整；同版本换包没有完整身份绑定 |
| Plugins | 5% | 7.2 | 6.8 | 信任与注册回滚已实现；禁用后遗留 context 能恢复可执行工具 |
| 恢复 / 一致性 | 10% | 7.0 | 6.5 | 主审跨域评分；租约、checkpoint 与不确定回执处理存在，恢复清账仍有缺口 |
| 产品集成 / 生产验收 | 10% | 5.5 | 4.0 | 主审评分；最终包的实际应用操作与故障矩阵未完成 |
| **加权结果** | **100%** | **7.3** | **6.6** | 四舍五入后的工程评估 |

**架构和逻辑实际达到了什么层级**

```mermaid
flowchart TD
  UI[Studio / Desktop] --> CP[Control Plane]
  CP --> Turn[会话入口：租约、取消、checkpoint]
  CP --> Plan[Proposal 与用户确认]
  Plan --> DAG[DAG：依赖、并发、审核、返工]
  DAG --> Child[绑定 Agent 的子会话]
  Child --> Turn
  Turn --> Direct[Direct Loop]
  Turn --> Worker[Worker Hub / 原生 Harness]
  Direct --> Facts[持久消息、工具证据、完成契约]
  Worker --> Facts
  Facts --> DAG
  Facts --> View[任务状态与时间线投影]
  View --> UI
  Extensions[Memory / Skills / Plugins / Policy] --> Turn
```

Agent Loop 已包含工具执行、错误与预算处理、流式输出、压缩、取消、checkpoint、持久恢复和完成判定，已经超出简单重复调用模型的循环。Direct 流式、Direct 非流式、Worker 仍为三条路径；共享函数已减少分化，但输入事实与上下文必须一起统一。当前网页证据缺失就是“共用判断函数，但没有传同样输入”的实例。

Multiple Agent 通过持久 task/run/session 和明确 execution boundary 执行，具有绑定快照、委派深度、权限继承与控制接口。[公共入口](C:/project/my-mate/services/control-plane/src/app.ts:10017)与 [runner 注入](C:/project/my-mate/services/control-plane/src/app.ts:10788)连接主会话及子会话。它不是只把几次 LLM 请求放入 Promise.all；但“存在这些机制”仍不等于长任务和进程恢复已全部可靠。

DAG 的明确拓扑、Reviewer 与 rework 是产品特征。关键不变量是：消费者使用固定上游结果，旧执行者不能越过新租约写入，每次执行只计一次预算，控制节点不依赖无关 Provider 能力，异常能够收束到可解释状态。本轮已确认前几轮多项修复有效，但下面两个 DAG 缺陷仍违反这些要求。

Memory 在 relational-primary 下有 canonical 记录、版本、来源、候选和事件的事务；索引及兼容镜像作为派生数据。file-json 仍是另一种一致性合同，不能继承关系主存的多记录原子性保证。Skills/Plugins 的权限治理较充分，目前更需要固定代码身份和正确卸载，而非再增加一层扩展抽象。

**与三个参照框架的比较**

| 维度 | Codex：官方资料 | Hermes：官方架构 | DeepSeek Harness：本地源码 | My Mate 的差距与选择 |
|---|---|---|---|---|
| Loop 与入口 | Thread → Turn → Item；逐项事件、steer、interrupt、resume | CLI/Gateway/其他入口复用 AIAgent；Provider、工具、重试、压缩与持久化集中处理 | 统一 inbox，turn/step/tool 持久事件，能力作为可组合服务 | 具备同类组成；应统一事实和上下文合同，同时保留协议适配 |
| 多 Agent | 并行委派、后续指令、等待、关闭，子线程继承权限 | 委派工具复用 Agent 核心 | 可替换 subagent provider，能力匹配明确 | 已进入同类能力范围；需证明委派失败、取消及重启组合的正确性 |
| DAG / 审核 | 所读资料未证明与本项目完全等价的显式 DAG/rework | 架构重心是统一 Agent 核心、委派和后台任务 | 重心是 Session 事实与可组合能力 | 显式 DAG 值得保留；节点数量不能作为综合领先证据 |
| 恢复与上下文 | 事件生命周期、resume/fork、最终 turn 状态 | SQLite/FTS5、Session lineage、压缩 | 模型可见输入必须能从持久日志重建，并有运行时不变量 | 将请求上下文、工具证据、结果版本及终态绑定起来；不能只保存最终文本 |
| 扩展生命周期 | Skills、MCP、插件及审批/能力配置 | Memory/Context provider 与插件入口 | Cordis 注册作为可撤销 effect，卸载时清理 | 本项目禁用与完整代码身份仍有已复现问题，应先补这些边界 |

My Mate **在架构种类与功能覆盖上属于同类 Harness**；生产可靠性和任务效果是否相当，当前没有相同模型、任务、工具、预算与故障条件的横向 benchmark 支持。不给竞品虚构数值分，也不把资料未展示的功能当成不存在。DeepSeek 本地版本标注 developer preview；Codex 官方 App Server 的部分传输/API 同样明确标注实验性，不能把所有参照都当成已验证的统一生产标杆。

最值得借鉴的是：Codex 的可观察执行生命周期、Hermes 的多入口共享核心、DeepSeek 的持久日志重建不变量。这些可以逐步落到现有实现。

**当前确证的五项问题**

| 优先级 | 问题、触发与影响 | 源码与本轮证据 | 最小修复方向 |
|---|---|---|---|
| **P1** | **Worker DAG 的依赖读取门禁误拦控制节点。** gate 位于 human_gate / 纯控制分支之前。完整 runner 的 End → End 流程被拒，Provider 调用数为 0；Join/End/人工节点不应为不使用的模型工具能力失败 | [agent-dag-runner.ts:3843](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3843)；[完整 runner 日志](C:/project/my-mate/tmp/review-current/closure-dag-reader.log) | 先区分控制节点与 Agent 节点；仅对真正需要延迟读取的执行输入校验能力。对 Agent 节点补实际 Worker reader 桥，或在规划/准入前明确拒绝不支持的组合，不能伪造 capability=true |
| **P2** | **已派发预算预留在旧 owner 消失后无法收束。** dispatched 预留不被 TTL 回收，新 owner 不能结算旧 owner。实际使用 0 工具轮、上限 4 时，旧预留仍占 4，新 generation 的合法重试被拒 | [回收条件](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:139)、[结算/释放 owner 检查](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:264)；[SQLite 复现](C:/project/my-mate/tmp/review-current/closure-dag-budget.log)。未运行精确 kill 点 | 在恢复时由有效租约持有者对账旧 generation 的 durable run/job/checkpoint，区分仍执行、不确定和已终态；原子接管/结算，不能简单按 TTL 释放后盲目重放 |
| **P2** | **新 Worker 会话缺少网页证据要求。** “AAPL 今日股价”不调用网页工具直接给数值，Direct 判 incomplete，Worker live/recovery 均 satisfied | [公共分派](C:/project/my-mate/services/control-plane/src/app.ts:10100)、[Worker 完成输入](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:868)；[定向复现](C:/project/my-mate/tmp/review-current/astra-loop-closure/probe.log) | 共享 capability projection / 完成上下文，在首个 Worker checkpoint 持久化；恢复继续使用原请求和固定上下文 |
| **P2** | **Skill 同版本换包后，旧 invocation 仍消费新脚本和资源。** version/SKILL.md 不变、脚本及其合法 digest 和资源改变后，旧 invocation 被复用；真实 runner 准入准备挂载新内容 | [skill-host.ts:504](C:/project/my-mate/services/control-plane/src/skill-host.ts:504)、[脚本准入](C:/project/my-mate/services/control-plane/src/skill-host.ts:561)；[探针](C:/project/my-mate/tmp/review-current/astra-memory-closure-probes.log)。Docker 边界使用检查器，未实际运行容器 | 完整包 digest 绑定 invocation，覆盖 manifest、说明、脚本、资源；同版本内容变更拒绝或生成新身份；执行固定快照 |
| **P2** | **Plugin 禁用后，遗留注册 context 可以恢复可执行工具。** 插件仍显示 disabled，旧回调再次 registerTool 后 registry.executeTool 成功；listener 也继续存在 | [禁用](C:/project/my-mate/services/control-plane/src/plugin-host.ts:410)、[注册上下文](C:/project/my-mate/services/control-plane/src/plugin-host.ts:508)；[纯本地执行探针](C:/project/my-mate/tmp/review-current/astra-memory-closure-probes.log) | 注册窗口或实例 generation 失效控制；disable/reload/失败回滚统一注销，增加可选 disposer，并明确已运行调用的 drain/cancel 行为 |

Skill 问题需要有权更新本地包；Plugin 问题涉及显式信任的进程内插件。它们是代码身份和生命周期一致性缺陷，不是已证实的不受信插件越权或容器逃逸。

Worker 当前明确声明 dependency_result_reader=false。对确实需要该工具的 Agent 节点保守拒绝是安全边界，但缺少真实 bridge 是可用性限制；对不使用该工具的控制节点统一拒绝则是上表中的实际错误。有限预算且不支持 pre-tool admission 的 native Worker 同样会明确拒绝，**不会自动回退 Direct**；[旧证据文档](C:/project/my-mate/docs/evidence/direct-worker-recovery-20260915.md)已纠正相反表述。

另有一项尚未动态复现的终态竞态风险：[runner 的 terminal fast path](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2581)在获取租约前补写事件，没有传 fence，而 [event store](C:/project/my-mate/services/control-plane/src/agent-dag-event-store.ts:251)只在调用者提供 fence 时检查。旧进程读到终态、新 owner 恢复之后，旧终态事件可能后到。本轮不将它计入上述五项动态确证缺陷，但也不能标记为已闭合；应加入恢复包，以暂停旧读取者、推进新 generation、再恢复旧 append 的交错实验验收。

**旧问题的关闭状态**

| 历史项 | 本次判定 |
|---|---|
| S1/S2：Worker 丢工具名称、结构化错误码及新 ID 授权重试语义 | 已闭合。真实 Claude adapter payload 经 live/recovery/Direct 得到一致合同；失败历史仍保留。Windows 长输出 fixture 红灯也已修复 |
| S3：大结果 marker 丢 digest/ref | 已闭合于定向验证。1 MB marker 保留两者，约 1 MB 中文/emoji 的公开 reader 123 页完整还原 |
| S4：reader 未约束 consumer pin | 当前完整绑定校验已实现；本轮使用不同 agent_run 产生两个不同 result_id，未 pin 的 R2 被拒。旧复现曾复用同 run，存在幂等合并干扰，旧日志不应作为有效 R2 放行证据 |
| S5：durable runs 与 reservation 重复计数 | SQLite store 回归已闭合；合法第二项准入、第三项限流得到验证。完整 relational-primary runner 双 started 屏障仍需补齐 |
| S6：未派发 reserve 崩溃后旧 key 永久冲突 | 未派发预留接管、request shape 与实时容量检查已补；不能把整个预算恢复包宣告闭合，已派发预留仍有本次 P2 |
| S7：Memory 普通 mutation 缺 CAS、返回底层冲突 | relational-primary 普通 update/delete/restore/expire/supersede 已带 expected version；HTTP PATCH/DELETE/restore 返回领域 409，非冲突 SQLite 错误不被吞并 |
| 原 P1 基线与其他已修项 | Worker checkpoint 准入与公共租约分派、关系化 Reviewer writeback 的当前回归通过；Memory Agent/workspace 隔离有定向负例；后台会话 workspace/草稿的最终包应用验收仍应保留。不得将上述 S 编号替代历史 P1-1～P1-4 |

Memory 审批事务、expiry 指标分母、真实检索及 A 创建/B 自动召回持久 context 均有证据。本次四条正向检索样本达到 precision/recall=1.0，门槛为 precision≥0.95、recall=1；这是小样本路径门禁，不能解读成生产召回准确率。Session-local funnel 不等于跨会话聚合看板，二者范围应明确。

**本轮验证及其边界**

| 验证 | 本次结果 | 解释 |
|---|---|---|
| [Control Plane TypeScript](C:/project/my-mate/tmp/review-current/closure-control-plane-check.log) | 通过，exit 0 | 最终收束源码 noEmit |
| [Studio check](C:/project/my-mate/tmp/review-current/closure-studio-check.log) | 408/408，exit 0 | 语法、Node 测试、smoke markers、图布局；不是实际应用 E2E |
| [公共分派 / dispatcher / 关系化 Reviewer](C:/project/my-mate/tmp/review-current/closure-app-boundaries.log) | 11/12，exit 1 | 唯一失败是 agent-turn-dispatcher.test.ts:37 的精确 capability 对象漏了新增字段；属于未同步的回归断言，不能把此门禁写成通过 |
| [Worker 原测试逻辑隔离副本](C:/project/my-mate/tmp/review-current/astra-loop-closure/focused.log) | 25/25 | 使用真实 adapter/builder，临时初始化替代 app helpers；不是完整 native 容器链 |
| [Loop 定向探针](C:/project/my-mate/tmp/review-current/astra-loop-closure/probe.log) | 3 个断言通过 | 一个确认缺陷存在，两个确认 source request / DAG context 正确 |
| [Memory / Skills / Plugins](C:/project/my-mate/tmp/review-current/astra-memory-closure-tests.log) | 31/31 | 含 Memory 13 项、第二进程 stale check、HTTP 和真实本地检索 |
| [扩展探针](C:/project/my-mate/tmp/review-current/astra-memory-closure-probes.log) | 两个缺陷复现 | Skill 到 Docker 准入边界；Plugin 纯本地 handler 实际执行 |
| [DAG budget](C:/project/my-mate/tmp/review-current/closure-dag-budget.log) | 6 个断言通过 | 五项正确行为，一项遗留预留缺陷；不是六项产品验收全绿 |
| [DAG reader / control](C:/project/my-mate/tmp/review-current/closure-dag-reader.log) | 3 个断言通过 | 123 页 / pin / marker 正确；控制节点阻断为缺陷复现。部分临时用例保留历史标题，以断言和输出为准 |
| [DAG 继承 / pin / rework 定向回归](C:/project/my-mate/tmp/review-current/closure-dag-focused.log) | 7/7 | 隔离副本提取相同测试体；角色、深度、权限预算、坏 pin/digest、超预算、human gate、并行审核及下游重绑定 |
| [此前 Desktop resilience](C:/project/my-mate/output/desktop-conversation-resilience-e2e/2026-09-15T15-04-24-175Z/evidence.json) | 未完成，ok=false | 发起、断线重连、刷新后导航超时，未执行服务重启；不据此证明恢复成功或失败 |

Windows 沙箱首次阻止 Node 子进程的 spawn EPERM 已保留为环境尝试日志；表内 CP/Studio/应用边界结果来自可执行的最终检查。没有把环境拒绝计为产品 bug，也没有把失败复现的 pass 计为修复成功。

最终安装包未按当前源码重建并完成应用端矩阵；本轮未调用真实用户 Provider、未运行真实 Skill 容器、未执行全仓 CI 或竞品 benchmark。此前 CDP 脚本的“physical mouse”标签不准确：CDP/DOM 输入不能证明 native 操作，且其无条件 click fallback 可能重复动作。这是验收实现需修正的缺口，不应保留为已通过的物理点击证据。

**后续落地顺序与退出条件**

| 顺序 | 工作包 | 责任及退出条件 |
|---|---|---|
| 1 | Worker DAG 能力门禁与依赖读取 | 一位 Terra 负责 runner/dispatcher/schema。纯 Join/End/human gate 无 Provider 能正常收束；带依赖 Agent 的小输入及分页输入有明确支持路径；未支持组合在执行前给出可解释错误 |
| 2 | 预算恢复对账与终态事件 fencing | 一位 Terra 接续同一 runner 工作包，避免同文件并行覆盖。真实 relational-primary 双节点屏障；reserve 后和 dispatched 后分别杀进程、换 owner；旧工作状态与新准入一致，副作用不盲重放，结算异常仍能 drain；旧 reader 不能在新 generation 后补入过时终态事件 |
| 3 | 完成上下文与恢复一致 | 独立 Terra，可与上项并行。公共入口生成并固定完成上下文；当前信息、授权重试、委派失败、长答案分别在 Direct/live/recovery 中一致；API 接线测试必须覆盖 fresh Worker |
| 4 | Skill 完整包身份 | 独立 Terra。脚本/资源/manifest 任一改变不能沿用旧 invocation；新加载、升级、回滚可追踪；真实容器执行已验证的固定内容 |
| 5 | Plugin 生命周期 | 独立 Terra，槽位允许时并行。禁用、重新发现、失败回滚均使旧 context 失效；清理 callback 恰好一次；新实例正常，旧异步回调不能恢复能力 |
| 6 | 修正门禁并做最终包验收 | 主审统筹。同步 capability 回归断言；修正 CDP 重试与证据命名；构建绑定源码/runtime/exe 指纹的安装包，再跑下面用户路径 |

最终应用端矩阵至少覆盖：同 workspace A/B 新任务、归属、运行指示与取消；自然语言生成 Proposal → 确认 → 并行分支 → 汇总 → 审核拒绝/返工 → 唯一终态；CP/Worker 在副作用已完成但回执未确认时重启及并发 Continue；长正文刷新恢复；Memory 提议/审批/新任务召回和 Agent/workspace 隔离；真实 Skill 容器成功、失败、撤销、版本变更；native 目录选择器。Deterministic Provider 与真实服务分别记证据，API 预置 DAG 不代替自然语言规划。

之后再根据实测负载推进任务树总预算、全局公平调度与限流、规模化 Memory 语料及回答使用质量。当前预算主要按 DAG 计数；如果产品承诺整个任务树成本上限，需要明确 root 预算合同。Control Plane app.ts、conversation-provider.ts、agent-dag-runner.ts 和 Studio app.js 体量很大，可沿已经稳定的事实归一化、完成上下文、预算事务与 UI 投影边界逐步拆分；不建议为了文件行数发起整库重构。

**比较来源**

- [Codex App Server 官方文档](https://learn.chatgpt.com/docs/app-server)：本次主审重新实际读取，依据 Thread/Turn/Item、resume/fork/steer/interrupt 与终态事件及实验性边界。
- [Codex Subagents 官方文档](https://learn.chatgpt.com/docs/agent-configuration/subagents?surface=app)：同轮此前已实际读取，依据委派、后续指令、等待/关闭与权限继承。
- [Hermes Architecture](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)：沿用同轮取得的[官方页面文本](C:/project/my-mate/tmp/review-current/snapshot-hermes-architecture.txt)，本次重新核对 AIAgent、多入口、存储与插件段。
- DeepSeek 本地 [Architecture](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/architecture.md) 与 [request reconstruction invariant](C:/Users/shaw3/Downloads/deepseek-harness-master/packages/core/agent-loop/src/invariant.ts:37)：本次重读。Archive 的远端 commit 未核实，不声称是远端最新版本；[本轮来源指纹](C:/project/my-mate/docs/reviews/2026-09-15/closure-review-comparison-sources.json)保存所读文件。
