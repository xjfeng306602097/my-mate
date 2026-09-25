# My Mate：当前架构评审与后续落地清单

> 历史快照：后续修复与 2026-09-16 的 Astra 复核见[最新评审](C:/project/my-mate/docs/reviews/2026-09-15/current-harness-review.md)。下文分数、缺陷和测试结果仅对应当时源码，不代表最新状态；旧 S4 的同 run 复现实验存在幂等合并干扰，最新报告已用不同 run/result 重新验证。

评审日期：2026-09-15。对象是 `C:/project/my-mate` 的当前未提交工作区，HEAD 为 `363a6c6c594deb71c8d04a3ef3e9a838d76560fa`，不是已安装版本。上一轮 Terra 实施任务已收束；三位新 GPT-6 Astra 对收束后的快照分域审查，主审复核代码、日志、类型检查与竞品资料。本轮只交付评审、隔离复现及文档，没有继续修改产品实现。[源码指纹](C:/project/my-mate/docs/reviews/2026-09-15/snapshot-review-source.json) 用于区分旧报告与本次结论；[最终核验记录](C:/project/my-mate/docs/reviews/2026-09-15/snapshot-review-validation.json) 确认 15 个关键源码文件在评审期间保持不变。

**结论：架构方向合理，已经具备真正 Agent Harness 的核心能力；综合实现成熟度约 7.1/10，验证充分度约 6.4/10。目前尚不足以宣称达到 Codex、Hermes 等完整产品的可靠性水平。** 显式 DAG、审核返工、不可变结果绑定、子会话和治理机制值得保留。主要差距集中在不同执行入口对同一事实的解释，以及预留、执行、恢复之间的事务边界。

这不是建议重写整个系统。下一阶段应先让现有 Loop、DAG、Memory 的共同规则保持一致，再补最终安装包的应用端验收；新增更多 Agent、节点类型和平台抽象不会自动解决这些问题。

**评分依据**

三份独立分域报告为 [Loop / Worker](C:/project/my-mate/docs/reviews/2026-09-15/astra-loop-snapshot-review.md)、[Multiple Agent / DAG](C:/project/my-mate/docs/reviews/2026-09-15/astra-dag-snapshot-review.md)、[Memory / Skills / Plugins](C:/project/my-mate/docs/reviews/2026-09-15/astra-memory-snapshot-review.md)。审查员知道旧问题与实施范围，因此是独立复核，不是盲审。它们分别执行了当前源码的定向验证，未用旧测试通过数冒充本次结果。

统一标尺：4 分表示主路径可运行；6 分表示有持久化、恢复和定向故障验证；8 分要求跨入口、协议、进程组合的充分证据；10 分还要求长期生产数据和可复现比较基准。分数是工程判断，误差约 ±0.5，不是成功率、性能值或竞品排行榜。小幅分数变化不能当作生产质量趋势。

| 领域 | 权重 | 实现 /10 | 验证 /10 | 当前判断 |
|---|---:|---:|---:|---|
| Agent Loop / Provider | 25% | 7.2 | 6.5 | Direct 7.5、Worker 7.0；已经共享完成判定，输入归一化仍不一致 |
| Multiple Agent | 15% | 7.3 | 6.6 | 委派、子会话、权限继承、并发与控制真实存在；任务树总预算未形成统一承诺 |
| DAG / Workflow | 20% | 7.3 | 6.6 | 结果 pin 修复有效；分页读取与预算恢复仍有明确缺陷 |
| Memory | 10% | 7.8 | 7.4 | 关系主存审批事务已闭合，真实检索和跨会话证据已新增 |
| Skills / Plugins | 10% | 7.8 | 7.0 | 权限、版本及执行边界较完整，真实容器与资源卸载验收不足 |
| 恢复 / 一致性 | 10% | 6.7 | 6.2 | fencing、checkpoint、未知回执保守处理已有实现，组合故障仍欠验证 |
| 产品集成 / 生产验收 | 10% | 5.5 | 4.0 | 部分 Desktop 场景有历史证据，当前最终包全矩阵未通过 |
| **加权结果** | **100%** | **7.1** | **6.4** | 前五项依据 Astra 分域评分，后两项由主审跨域评定 |

**当前架构实际达到了什么程度**

```mermaid
flowchart TD
  UI[Studio / Desktop] --> CP[Control Plane]
  CP --> Turn[会话入口：租约 / 取消 / checkpoint]
  CP --> Proposal[Proposal 与确认]
  Proposal --> DAG[DAG：依赖 / 并发 / 审核 / 返工]
  DAG --> Child[绑定 Agent 的子会话]
  Child --> Turn
  Turn --> Direct[Direct 流式与非流式 Loop]
  Turn --> Worker[Worker Hub 与原生 Harness]
  Direct --> Facts[消息 / 工具结果 / 完成契约]
  Worker --> Facts
  Facts --> DAG
  Facts --> View[任务与时间线投影]
  View --> UI
  Extensions[Memory / Skills / Plugins / Policy] --> Turn
```

主会话与 DAG 子会话复用 `streamSessionConversationTurn` 外壳，见 [app.ts](C:/project/my-mate/services/control-plane/src/app.ts:10017) 与 [runner 注入](C:/project/my-mate/services/control-plane/src/app.ts:10788)。因此 Multiple Agent 已超出简单并行调用模型的程度。持久的 DAG/task/run/session、审核结果、返工失效、租约 fencing 和明确 execution boundary 都是实质能力。

内部仍保留 Direct 流式、Direct 非流式、Worker 三条执行路径。复用函数之后，工具名称、错误码、finish reason、预算状态和上下文参数仍可能转换不同。当前 S1/S2 是这种分化的可运行证据。下一步应统一事实结构和状态计算，保留各 Provider 的协议适配；无需先把所有循环机械合成一个大函数。

DAG 的显式拓扑与 review/rework 是产品特色。它的可靠性条件是：消费者始终读取被绑定的结果，预算每次只计一次，旧 owner 不能越过新 fence 写入，任何异常都能到达可解释终态。当前已具备大部分机制，但读工具和预算事务尚未满足全部条件。

Memory 在 relational-primary 下已经有 canonical 权威记录、版本、来源、候选和生命周期事件的事务。JSON 镜像与检索索引是派生物。保留 file-json 兼容分支意味着维护两种一致性契约；它不能获得关系事务的多记录原子性保证，应在支持矩阵中明确用途和退出条件。

**与 Codex、Hermes、DeepSeek Harness 的对照**

| 维度 | Codex：官方资料 | Hermes：官方架构 | DeepSeek Harness：本地源码 | My Mate 的判断 |
|---|---|---|---|---|
| Loop / 状态 | Thread → Turn → Item；逐项事件；steer、interrupt、resume；完成事件携带终态 | CLI/Gateway 等复用 AIAgent，集中处理 Provider、工具、重试、压缩与持久化 | turn/step/tool 持久事件；模型请求从 Session log 重建并校验不变量 | 组成已齐；需要消除实时、恢复与不同执行边界的语义分叉 |
| Multiple Agent | spawn、follow-up、wait、close；子线程可检查、继承沙盒策略 | 委派工具与共享 Agent 核心 | 可替换 subagent provider，启动前检查能力匹配 | 委派与子会话已达同类能力范围；稳定性仍需跨进程压力证据 |
| DAG / Review | 本轮资料未证明与 My Mate 等价的显式 DAG/rework 协议 | 所读架构重心为统一会话核心、委派和后台工作 | 核心重心为可组合能力与 Session 事实 | 显式 DAG 值得保留；不能用节点类型数量证明综合领先 |
| 恢复 / 上下文 | thread resume/fork、事件和中断状态 | SQLite / FTS5、Session lineage、上下文压缩 | 模型可见内容必须可由日志重建，运行时校验请求与记录一致 | 有恢复机制，但尚缺“输入版本、动作、完成状态、正文”跨边界一致的完整验收 |
| 扩展 | Skills/MCP/插件配置、能力与审批边界 | Memory provider、Context engine 与插件生命周期 | service / provider / consumer 可组合，插件注册随生命周期撤销 | My Mate 治理充分；当前优先补真实执行与生命周期验证 |

可以说 My Mate **已经进入同类 Harness 的架构范畴**。还不能说它达到三者相同的可靠性：没有进行相同模型、任务、工具、预算和故障条件的横向 benchmark。竞品在本轮也不是全部经过生产验证的统一标杆：DeepSeek 本地 README 标注 developer preview，Codex App Server 文档对部分传输/API 明确标注实验性。未展示的功能不能直接记作竞品缺失。

最值得借鉴的是三条具体规则：Codex 的可观察执行生命周期；Hermes 的多入口共享核心；DeepSeek 的“模型输入必须能由持久日志重建”。这些规则可以逐步加到当前实现，不需要照搬它们的整体组织方式。

**本次仍然确认的七项问题**

以下 S 编号只用于本快照，不替代历史 P1-1～P1-4。P1 优先处理运行事实不一致；P2 为条件触发的正确性、恢复、效率或错误处理缺陷。本次为 1 项 P1、6 项 P2；另列证据缺口，不把缺测试全部当作产品 bug。

| 编号 | 级别 | 问题、触发与影响 | 当前证据 / 最小修复 |
|---|---|---|---|
| S1 | P1 | native `tool_result` 不带 name 时，实时路径用摘要覆盖已知工具名，恢复保留原名。同一失败 `web_fetch` 在实时为 incomplete，恢复为 satisfied | [结果消费](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:773)、[真实 Claude payload](C:/project/my-mate/services/runtime-worker/src/provider-adapters/claude-sdk.ts:86)；定向差异已复现。优先保留已配对 call 的身份，实时/恢复共用规范化 |
| S2 | P2 | Worker 把结构化结果包入 `content.result`，丢失完成判定所读的顶层 code；授权失败后不同 action ID 重试成功，Direct 已完成，Worker 仍等待 | [结果转换](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:203)；同逻辑输入差异已复现。保留 code/message/ok 的既有语义，不删除历史失败来伪造成功 |
| S3 | P2 | 大结果压缩 marker 会因内联全部页 URL 超限，降级到只剩 truncated/bytes，消费者没有字段 digest/ref 调读工具 | [提前降级](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1606)；1 MB 字段复现。仅保留一个短引用与必要身份，页数由 reader 返回 |
| S4 | P2 | 分页 reader 允许读取同直接上游的任意 result；即使消费者 pin R1，持有 R2 ID/digest 仍可读 R2 | [reader](C:/project/my-mate/services/control-plane/src/agent-dependency-result-reader.ts:55)；公开工具复现。要求请求匹配 consumer 的持久 binding 并复用完整身份验证；当前没有跨 workspace 泄漏证据 |
| S5 | P2 | 首节点的 run 已计入 durable used，reservation 仍活动，准入重复计数；max runs=2 时第二个合法并行节点被拒 | [预算公式](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:171)、[run 计数](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:4004)；SQLite 顺序复现。run 创建/计数与 reservation 转 consumed 原子衔接 |
| S6 | P2 | reserve 提交后、generation 落盘前崩溃，新 owner 重用同键，即使 TTL 到期仍冲突，正常恢复可能卡住 | [旧键检查](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:137)、[generation 键](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2970)；SQLite 行为确认，精确进程 kill 未运行。将 claim/reserve 原子化或由新 fenced owner 安全处理未派发预留 |
| S7 | P2 | 普通 Memory 更新与候选批准竞争时没有统一版本 CAS；外键安全回滚陈旧更新，但抛底层 SQLite 异常 | [普通写入](C:/project/my-mate/services/control-plane/src/memory-store.ts:284)、[更新](C:/project/my-mate/services/control-plane/src/memory-store.ts:494)；确定性交错已复现。复用 expected version 与领域冲突类型；批准结果和历史未丢失 |

S1/S2 的日志在 [Loop 定向结果](C:/project/my-mate/tmp/review-current/snapshot-loop-directed.log)；S3/S4 在 [reader 结果](C:/project/my-mate/tmp/review-current/snapshot-dag-reader.log)；S5/S6 在 [预算结果](C:/project/my-mate/tmp/review-current/snapshot-dag-budget.log)；S7 在 [Memory 探针](C:/project/my-mate/tmp/review-current/snapshot-memory-probe.log)。这些日志有的故意断言错误存在；不能把它们的 pass 计为功能验收通过。

**哪些旧问题已经修好**

- A1：Worker 的零工具预算通过 `?? null` 保留，并新增输入验证；入口回归通过。尚不等于所有 native SDK 的零副作用验收。
- A2 的基础问题：失败和未配对工具不再无条件完成，恢复也保留真实失败动作；S1/S2 是剩余的转换差异。
- A3：真实 result builder → dispatcher → 持久化正文能保留长答案尾部，恢复消费者也保留全文。原始 Windows 测试的冒号目录 fixture 仍失败，见下方证据限制。
- A4：错误 dependency pin 现在经完整 runner 在派发前拒绝，calls=0，原 pin 不变。[当前证据](C:/project/my-mate/tmp/review-current/snapshot-dag-pin-verified.log)。
- A5：“没有 reader”已过时。公开工具可读 7 页 Unicode 并精确拼回，错误 digest、跨 workspace 被拒；S3/S4 尚需补齐。
- A8：relational-primary 下 Memory candidate 审批已原子化。create/update/delete 的非法备注和候选写失败注入均保持五表原状，重复决策被拒。
- A9：过期泄漏率的 0/10、1/10、10/10 已正确；实际检索和 Session A 创建、Session B 自动召回的持久 context 已有证据。不能继续说只有手填 ID 单测。

之前完成的 Reviewer 指定结果验证、返工绑定失效、bounded native Worker fail-closed、后台完成保留新任务草稿，也不应再以更早日志记为现存缺陷。特别是 bounded native 当前不会自动路由 Direct，旧文档该表述必须视为过时。

**架构上仍需完善，但尚未全部复现的边界**

预算 settlement 的 commit/release 位于 slot 释放与 drain 之前；异常可能让调度无法收束。预算 renew API 尚未接到 heartbeat，过期结算的返回值需要明确处理。两者与 S5/S6 属同一事务/生命周期工作包，应通过故障注入验证，不另立一套调度系统。

当前预算主要按 DAG 计数，子 DAG 有独立账本。若产品承诺整个任务树的成本上限，需要 root 预算下的原子预留；否则应明确 per-DAG 语义，不能让用户把节点上限误认为整树上限。跨 Provider 公平调度与全局限流也应由实际负载和等待时间数据驱动。

新 reader 在无 active Skill 的路径已验证；Skill 与 allowed tools 求交可能将其过滤。需要明确它是任务必需的输入读取通道，还是可被 Skill 去掉的能力，并验证 Direct 与 native Worker 的真实 schema。仅在 runner 的允许列表中加入工具不足以证明所有入口可调用。

Memory 质量门禁已接入真实检索，但目前主要是很小的负向语料，能发现无关命中不等于达到正向精度阈值。跨 Session 召回已证明，Session 局部 funnel 不显示跨会话聚合是观测范围限制。后续先增加正向标注语料和清晰指标范围，再决定是否扩建聚合界面。

Skills 的容器和任务权限路径合理；trusted 进程内插件拥有宿主权限，这是明示信任模型。当前插件禁用注销能力，但接口没有 dispose；将来支持持有 timer、连接和订阅的插件时，需要最小清理协议。不能将当前注销等同于任意第三方服务彻底停止。

Control Plane 的 app.ts、conversation-provider.ts、agent-dag-runner.ts 与 Studio app.js 较大，修改容易跨域。但行数本身不构成重写理由。先将共享的工具结果归一化、完成判定和预算事务从现有入口收拢，随后按已稳定边界拆分；保留一个权威字段定义及投影规则，降低重复实现风险。

**本次验收证据与生产边界**

| 检查 | 本次结果 | 解释 |
|---|---|---|
| [Control Plane check](C:/project/my-mate/tmp/review-current/snapshot-control-plane-check.log) / [Worker check](C:/project/my-mate/tmp/review-current/snapshot-worker-check.log) | 均通过 | 当前类型检查，不是全仓 CI |
| [Worker 原 suite 隔离副本](C:/project/my-mate/tmp/review-current/snapshot-loop-current.log) | 22/23 | 新全文测试在 Windows mkdir 冒号目录失败，之后有悬空 turn timeout；尚未进入全文断言 |
| [Worker 安全 ID fixture](C:/project/my-mate/tmp/review-current/snapshot-loop-safeids.log) | 23/23 | 仅 builder 的测试 run/node ID 改为 Windows 安全值；证明全文语义，不掩盖原 suite 红灯 |
| [Loop 定向检查](C:/project/my-mate/tmp/review-current/snapshot-loop-directed.log) | 3 个断言通过 | 两个缺陷差异复现，一个持久完成恢复校验 |
| DAG pin / reader | pin 1/1；reader 2/2 | 完整 runner 和公开工具入口；reader 同时断言正确行为及残留错误 |
| DAG budget | 两个期望正确行为的断言失败 | 当前 SQLite store 证明 S5/S6，尚缺完整 runner 屏障及精确 crash 实验 |
| [Memory 回归](C:/project/my-mate/tmp/review-current/snapshot-memory-atomic.log) / [探针](C:/project/my-mate/tmp/review-current/snapshot-memory-probe.log) | 9/9；故障/交错检查通过 | 当前 store 与真实检索，进程竞争用确定性交错模拟 |
| [既有 Desktop A/B](C:/project/my-mate/tmp/desktop-harness-acceptance/draft-regression-result.json) | 历史通过 | 两个会话完成、后台完成保留草稿；不是最终源码包的本次重跑 |
| [最近 Desktop resilience](C:/project/my-mate/output/desktop-conversation-resilience-e2e/2026-09-15T15-04-24-175Z/evidence.json) | 未完成 | 发起、断线重连、刷新有证据，导航超时，服务重启尚未执行；不能据此宣称重启恢复失败或成功 |

原始 Worker suite 的 Windows 路径问题归为验收可移植性阻断：当前 conversation Worker 目标为 Docker/Linux，尚无该路径正式支持 Windows native 的证据。修复 fixture 或在受支持 Worker 环境运行原链后，才能关闭这项红灯。

本轮未运行真实用户 Provider、真实 Worker 容器、整套 UI、全量 CI 或竞品 benchmark。历史 127 项 DAG、30 项 Memory/扩展通过数只作背景，不计为本快照重新验证。生产判断必须绑定最终源码/runtime/安装包指纹；API 预置 DAG 无法代替自然语言规划与确认，渲染器操作也无法代替 native 目录选择器验收。

**建议后续按五个工作包落地**

| 顺序 | 工作包 | 覆盖与责任边界 | 退出条件 |
|---|---|---|---|
| 1 | Worker 完成事实一致 | S1/S2；一位 Terra 负责 adapter→工具结果→完成契约及原测试修复 | 真实 adapter payload 经 Direct、live、recovery 得到一致的工具身份/结果语义；授权重试成功可结束，未解决写失败不能假完成；全文尾部保留 |
| 2 | DAG 依赖读协议 | S3/S4；一位 Terra 负责 reader、pin 校验、最小 marker | 仅凭 bounded bundle 可读 1 MB/Unicode 末页；未 pin 或变更 revision/producer 的结果被拒；active Skill 与实际 Provider schema 覆盖 |
| 3 | DAG 预算及恢复事务 | S5/S6 + settlement/TTL；与工作包 2 同一 owner 顺序处理 runner | relational-primary 双节点屏障同时 started，第三个受限；reserve 后杀进程，换 fence 仅执行一次；结算异常也有限退出 |
| 4 | Memory 冲突与质量验收 | S7；独立 Terra，可并行 | 普通变更与审批竞争返回领域冲突且五表一致；双进程/HTTP 验证；真实标注检索有正向发布阈值，保留权限和过期负向门禁 |
| 5 | 最终包应用端与故障验收 | 主审统筹，实施稳定后统一构建 | 下面的用户路径均有最终版本证据，失败如实保留 |

最终应用端矩阵：A/B 新任务与 workspace 归属、运行指示与取消；自然语言生成 Proposal→用户确认→并行节点→汇总→审核拒绝/返工→唯一终态；CP/Worker 在副作用完成但回执未确认时重启、并发 Continue；长答案刷新恢复；Memory 提议→审批→新任务召回及 Agent/workspace 隔离；真实 Skill 容器成功/失败/撤销/版本变化；实际目录选择器。Provider 使用 deterministic fixture 与真实服务分别记证据，不能互相替代。

工作包 1、4 可以与 DAG 工作包并行；2、3 共改 runner，应顺序整合。主审负责共同协议、差异 review、源指纹和最终应用验收。本报告只确定待办与验收标准，未启动新一轮实施。

**对照来源**

- [Codex App Server 官方文档](https://learn.chatgpt.com/docs/app-server)：本次通过浏览器实际读取，依据 Thread/Turn/Item、resume/fork/steer/interrupt、状态通知和实验性边界。PowerShell 抓取 SSL 失败没有作为产品问题。
- [Codex Subagents 官方文档](https://learn.chatgpt.com/docs/agent-configuration/subagents?surface=app)：本次浏览器实际读取，依据并行委派、后续指令、等待/关闭、线程检查和权限继承。
- [Hermes Architecture](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)：本次 HTTP 200 并读取，[页面文本快照](C:/project/my-mate/tmp/review-current/snapshot-hermes-architecture.txt)。
- DeepSeek 本地 [Architecture](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/architecture.md) 与 [请求重建不变量源码](C:/Users/shaw3/Downloads/deepseek-harness-master/packages/core/agent-loop/src/invariant.ts:37)：本次重新读取；本地 commit 未核实，不声称远端最新。其余前轮来源指纹保存在 [历史核验记录](C:/project/my-mate/docs/reviews/2026-09-15/reaudit-final-validation.json)。
