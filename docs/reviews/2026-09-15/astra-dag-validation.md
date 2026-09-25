# Multiple Agent / DAG 独立复核

日期：2026-09-15。对象：当前工作树，包含未提交实现；不代表安装包。仅阅读源码、既有测试和日志，未执行 Provider、修改产品、重跑会写入数据的 fixture 或改动运行数据。只新增本文。复核重点为 current-architecture-reassessment.md 的 R3、R6、R11，并检查更早的 dag.md 与 multi-agent-extensibility.md 是否仍适用。

**独立评分：Multiple Agent 7.0/10，DAG 7.0/10，均约 ±0.5。** 有真实的生命周期、恢复和结果协议，超过“并行发几个模型请求”的水平；产物归属与最终审核边界仍可破坏结果真实性，尚不支持 8 分所需的跨入口、跨进程、原生执行全链路可靠性结论。评分不等于任务成功率，也没有给未审计的竞品统一打分。

DAG 的治理结构完整性明显高于结果验收可靠性，整体 7 分同时考虑两者。默认执行边界在 [config.ts:323](C:/project/my-mate/services/control-plane/src/config.ts:323) 为 control-plane-in-process，runtime-worker 是显式可选配置；默认进程内执行本身不是缺陷，不能据此否定已有多 Agent 功能，也不能把进程内测试算作生产 Worker 行为等价的证明。

| 评分依据 | Multiple Agent | DAG |
|---|---|---|
| 已有能力 | 持久 task/run/session、绑定快照、父子关系、并发、follow-up、取消和恢复 | typed dependency、结果 pin、有界普通依赖输入、review/rework、人类 gate、租约 fencing |
| 核心扣分 | 同一共享工作区的产物可错归节点；树级预算未建立；原生执行证据可靠性仍依赖 Worker 合同 | 完成却报预算阻塞；Reviewer 输入与审核写回绕开 pin；产物验收依赖错误归属 |
| 证据上限 | 有服务端确定性与进程恢复历史证据，无本次真实 Provider 长跑 | 有多进程恢复历史证据；本次只复核日志及源码，无完整 UI→Worker→审核→重启验收 |

## 证据分级和 fixture 核验

- A：本次独立执行且有行为断言。本评审没有 A 级产品测试。
- B：阅读既有可复核 fixture 和日志，并逐段核对当前实现。R3、R6 属于 B。
- C：当前源码确认结构事实或失配路径；用户可见事故尚未运行复现。R11 属于 C。
- D：架构风险或待验证假设，不能当作已发生事故。跨 DAG 树预算的用户承诺、终态事件并发竞态影响属于该层。

[probe.mts](C:/project/my-mate/tmp/re-review-dag-20260915/probe.mts:1) 设置独立 data root、file-json 后端和本地 fake Provider 连接，使用 Runner 的 turnHandler 返回确定性内容。脚本没有行为 assert，只输出两个结果。**exit 0 仅说明脚本正常结束，不是产品通过，甚至不是“缺陷断言通过”。** 日志中的具体值才是缺陷证据。本次未重跑脚本，避免改写既有运行数据。

[result.log](C:/project/my-mate/tmp/re-review-dag-20260915/result.log:3) 的第一例仅有一个普通节点、max_total_agent_runs=1、require_reviewer=false；返回节点 completed、DAG waiting_human、agent_runs=1，原因却称 required work 尚未完成。第二例使用依赖关系强制 A 在 B 前运行，只有 turnHandler 的第一次调用写 shared.txt，第二次仅返回文本；calls=2，B 仍持有 shared.txt、同一 SHA256、producer 为 B，且 B 的 expected_artifacts 检查 satisfied=true。它没有证明并行写、原生命令写、跨重启的归属表现；也不依赖缺少 Proposal 确认来判错，因为这里验证 Runner 层合同。

## 确认保留的问题

### R3 · P1：共享产物错归节点，导致错误验收

位置：[agent-dag-runner.ts:279](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:279)、[同文件:295](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:295)、[同文件:299](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:299)、[同文件:306](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:306)。证据 B，优先级 P1。

workspaceFileArtifacts 检查 owner Session 的整个 sandbox diff，把每个 added/modified 文件赋给当前 producerAgentRunId。随后才根据 task/session 判断 path_claim 归属，而且 seen 已使相同路径无法以 claim 来源重新进入结果。A 写文件后，B 无需产生文件即可领取 A 的文件。

验收只拿这组 artifact_refs 匹配交付物：[同文件:995](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:995)、[同文件:1061](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1061)。因此错误归属不只是展示问题，会使 B 的完成合同通过。这里的 verified 也不是独立 reviewer 的语义验证：日志 reviewer_agent_run_id=null、require_reviewer=false。

最小修复应放在产物收集与结果合同共同边界：先依据权威 claim/action lineage 判归属，显式依赖复用保留原 producer/result/version。原生命令无 claim 时需要可靠的本次执行证据；不要仅交换两个循环后仍把剩余全局 diff 归给 B。验收先覆盖 A 写/B 不写；再覆盖显式复用、并行写、同内容重写和恢复，断言 producer 与合同含义一致。

### R6 · P2：精确达到预算覆盖了真实完成终态

位置：[agent-dag-runner.ts:2664](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2664)、[同文件:2675](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2675)、[同文件:2741](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2741)。证据 B，优先级 P2。

执行批次完成后，任何计量 >= 上限都会先设置 budgetLimitReason；后面即使 allTerminal、Reviewer 已满足，budgetLimitReason 仍优先生成 waiting_human。日志中的单节点等额预算正好命中该路径，用户会被要求处理已经完成的工作。

修复应判断是否还有必须执行且受预算限制的工作，再决定是否阻塞；不能机械地把 >= 全改为 >。分别测试 run/tool/runtime 的边界值和“仍有工作/无剩余工作”，保留 gate、失败、未通过审核的阻塞语义。

### R11 · P2：Reviewer 的所见、pin、写回目标没有统一

位置：[agent-dag-runner.ts:1245](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1245)、[同文件:1252](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1252)、[同文件:3758](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3758)、[同文件:4198](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:4198)、[agent-orchestration-store.ts:828](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:828)。证据 C，优先级 P2；未证明完整并发误审核事故。

普通 dependencyResultBundle 在 [runner:1449](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1449) 读取已绑定 result ID，缺失即失败，在 [runner:1482](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1482) 应用 32 KiB 上限。这个 pin 主要覆盖 all-join agent_task；不能描述为所有控制节点都被固定版本。

Reviewer 另外递归枚举全部祖先，并为每项选择 latest result。executionEvidenceForSession 在 [runner:1213](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1213) 枚举全部 actions，没有动作数量或总序列化字节限制。compactEvidenceValue 虽有深度 6、字符串 8000 字符、数组 80、对象 100 字段的局部限制，却不能限制整个 Reviewer bundle。它可能远超普通依赖预算；32 KiB 也本来不代表整个模型上下文上限。

最终 verifyAgentTaskResult 重新按 task 选择 latest。调用传入 evidence.result_id 是 Reviewer 自己的结果 ID，作为审核证据关联存在，**不是上游审核目标的显式选择参数**。因此在版本变化条件下，模型所见、dependency pin 和实际被标记 verified/rejected 的对象缺少共同约束。现有 DAG 租约和排程会降低常规同图并发的触发面，不能据此声称已经观察到错审。

最小修复：Reviewer 复用 pinned、bounded 的结果投影；附加执行证据也设总字节和数量边界，超出部分保留可检索 ID。持久记录 review input 的 result IDs/digest，写回 API 明确要求目标 result ID，校验所见与目标一致。用大输入、Reviewer 中断恢复、上游新版本和显式 rework 验收，不需要另建整套 Reviewer 框架。

## 跨 DAG 树预算与恢复评价

父子 DAG 并非没有预算。当前 [conversation-tools.ts:2471](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:2471) 复制父 policy，而 [agent-orchestration-store.ts:368](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:368) 初始化子图自己的 usage。reconcileAgentDagUsage 在 [runner:1771](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1771) 只统计 workflow_run_id 等于当前 dag_id 的节点 runs，调度剩余额度也只读本图 [runner:2552](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2552)。因此**有 per-DAG 限制，没有从这条执行链得到整棵任务树预算保证**。depth 限制不能替代累计成本上限；也不能直接把父子 usage 相加作为结算，因为恢复 Session 已有累计值去重，父节点还可能包含等待子任务的时间。

该结构事实为 C；“用户承诺的总预算被绕过”需先确认产品承诺和嵌套实测，当前列架构债务，不伪装成成本事故。先明确计量口径和 root budget ownership；若确需任务树总上限，在现有委派入口与 tool admission 共享 reservation/settlement，并处理重试、取消、崩溃和重复汇报。无需先引入新调度平台。

恢复优点真实存在：同一恢复子 Session 的累计 usage 去重 [runner:1783](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1783)；lease-lost replay 可复用 Session，人工中断 checkpoint 保守拒绝自动恢复 [runner:3623](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3623)；已完成 checkpoint 缺持久结果时报错；本地子树 abort 与远端 lease cancel request 都有实现。既有 [服务端验收](C:/project/my-mate/docs/evidence/dag-subagent-e2e-20260912.md:1) 明确采用确定性 Provider、真实进程和存储，值得保留，但不能覆盖原生文件副作用漏记（主报告 R2）或真实 Provider 中断后的完整安全性。

## 旧报告需要更新的结论

| 旧结论 | 当前复核 |
|---|---|
| dag.md：自动 reviewer rework 不清 pin，P1 | 已过时。runner:3403 调用 invalidateDependencyResultBindingsForRevision；agent-orchestration.test.ts:4501 有对应回归用例。本次只确认实现与用例存在，未重跑。不能与 R11 混为一谈。 |
| dag.md：file-json 过期租约 read/delete/claim 竞态，P1 | 旧实现已替换。agent-dag-lease-store.ts:108 的 SQLite coordinator 事务包裹 claim（:253）和 reclaim（:381），文件为兼容镜像。原先“file-json 仍纯文件抢占”的判断过时，不代表所有存储原子性已经得到生产证明。 |
| multi-agent-extensibility.md：父取消不会 abort 正在运行的子图，P1 | 已过时。runner:2238 调用 :154 的跨 runner 本地 controller 树遍历；store:989-995 给远端活跃子图递归请求取消，heartbeat:2353 消费。已有取消用例，未在本次重跑。 |
| 同报告：Worker timeout 只 reject、不 cancelJob，P1 | 已过时。runtime-worker-conversation-turn.ts:745 使用 cancelAndFinish，:634-644 持有和重试 cancelJob 请求。本结论不等于所有原生 runtime 都已经正确中断。 |
| dag.md：终态事件 replay 无 fence，P2 | 结构仍在 runner:2287-2307，appendAgentDagEvent 的 fence 是可选字段（event-store:249）。但未跑并发 retry/recovery 与观察者消费场景，保留为待验证竞态，不称恢复已被证实破坏。 |
| current-architecture-reassessment.md：R3/R6/R11 | 保留；对 R11 应继续保留“静态、并发事故未复现”的限定。 |
| 旧验收中的 164 项、4/4 等 | 保留各自时点和范围；不能否定这里新增的边界日志，也不能合并成当前安装包成功率。 |

## 参照框架与落实顺序

只沿用主报告已核实的来源范围：[Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) 的并行委派、汇总和沙盒继承；[Codex App Server](https://learn.chatgpt.com/docs/app-server) 的 Thread/Turn/Item 与终态控制；[Hermes 架构](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture) 的统一 AIAgent 和 SQLite session lineage；已核实 DeepSeek 本地快照的 append-only session log 与可替换 subagent provider。本次没有重新抓取这些来源，也没有审计其全部源码，不能断言三者没有 DAG、没有结果审核或已经具备某个未公开恢复保证。

My Mate 的严格依赖、pin、review/rework、fencing 是值得保留的具体优势，不能由所读参照资料推出同类产品 parity。优先借鉴的是统一终态和可重建执行记录，而非增加 Agent 种类。

1. 先对齐主报告的 Worker 终态/副作用/预算合同（R1/R2/R7），避免 DAG 消费错误成功或缺失证据。
2. DAG 包单一 owner：先修 R3 的产物来源，再修 R6 的完成终态，随后收敛 R11 的有界输入和精确审核目标；各自保留能失败的行为断言。
3. 在这些基础上补 Reviewer reject→rework→新 pin→accepted、进程中断和原生文件修改的完整路径，核对 UI、持久 result、verification 与实际产物。
4. 明确 per-DAG/树级预算承诺，再补必要的根预算结算。另用最小并发测试确认终态 replay 的版本竞态后决定修复级别。

本轮评审支持继续做这些具体修复与验收，不支持立即认定产品成熟度已达到参照框架或重新重写 DAG 引擎。
