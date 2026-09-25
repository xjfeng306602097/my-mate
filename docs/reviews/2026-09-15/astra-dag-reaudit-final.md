# DAG / Multi Agent 当前代码独立复审

评审日期：2026-09-15。评审者：GPT-6 Astra 独立子代理。范围：当前工作区调用链，非历史报告复述；仅写报告和 `tmp/review-current` 隔离复现文件/日志，未修改产品代码或真实 Provider 配置。

**实现成熟度：7.2 / 10；验证可信度：6.6 / 10。** 已有可用且较完整的编排治理，但普通依赖的启动路径绕过既有 pin 校验，压缩引用缺少可读闭环，关系型预算预留与执行/恢复的衔接尚不完整。分数仅针对本次 DAG 范围，不代表全产品、真实 Provider 或线上可用性评分。

## 当前调用链与优点

- frontier 将依赖完成、显式路由、重试时间分开判断；runner 使用空闲槽回填而非整波等待，同时限制全局与 fanout 并发。
- executeNode 在输入证据/模型派发前绑定结果；typed dependency 包含 producer、result、revision、摘要、artifact/evidence 身份，32 KiB 总预算有显式溢出失败。
- reviewer 的 `bindReviewerResults` 确实校验既有 pin；回写前再次读取指定 result，核对 digest/revision/producer，`verifyAgentTaskResult` 指向检查过的 result ID，不会随 latest 漂移。本轮不重复旧 reviewer 缺陷。
- rejected review 优先走显式图路由，否则有限次数自动返工；返工会失效相关 dependency/review binding，再重排工作和 reviewer。
- DAG lease 使用代次 fencing；saveAgentDag 拒绝无 fence 的运行态写入和旧代次写入，完成后还有 lease/authority 检查。恢复先跳过活 lease，回收过期 lease，再由 recovery owner 持 lease 将中断节点排队，并保留 replay 来源。
- 预算 reserve/commit/release 有 SQLite 事务、幂等键、owner 检查和 TTL。当前 `relational_agent_dags.state_json` 保存完整 DAG（`primary-store.ts:217`），读取顶层 `budget_usage` 正确；此前所谓 envelope 层级读取错误不成立。

## 当前确证缺陷（4 项）

### 1. [P1] 执行入口会重写错误的既有 dependency pin，使校验失效

定位：`C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1820`；调用入口 `:3896`，后续消费 `:4155`。

触发：节点已有包含 digest/revision/producer 的持久化 dependency binding；所 pin 的同一 result payload 或绑定字段已不匹配；该节点经 runner 开始或恢复执行。

原因：`bindDependencyResults` 选中旧 result ID 后直接调用 `materializeResultBinding`。后者只以 `{result_id}` 验证，并从当前 result 重算其余字段；原 binding 被替换。后续 `dependencyResultBundle` 校验的已是新 pin。Reviewer 的专用绑定函数没有此错误。

影响：原应阻断的输入完整性错误变成一次成功派发，原 pin 证据还被覆盖。

本轮复现：将已有测试中的零摘要 pin 经完整 `runner.run` 执行，输出 `{"status":"completed","calls":1,"digestWasOverwritten":true}`；期望 `calls=0` 的断言失败。现有 `agent-orchestration.test.ts:1937` 只直接调用 bundle helper，故仍通过。

最小修复：已有 binding 时，先用原 binding 调 `validateResultBinding`，通过才补齐缺失字段；仅全新 binding 可从 result 物化。不要以重新计算掩盖 mismatch。

可证伪验证：同一错误 pin 经完整 runner 必须在 dispatch 前抛出/记录 binding mismatch，原 pin 不变；对 result 内容、revision、producer 三类 mismatch 分别测试；合法旧格式缺字段可显式迁移。

### 2. [P2] 压缩结果生成不可解析的内容/分页引用，消费者不能取回被截断数据

定位：`C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1583`、`:1607`、`:1612`；输入交付 `:4155`。

触发：上游 summary / typed_output 被字段或总字节预算截断，下游需要预览之外的内容。

原因：代码产生 `agent-dependency-result:<result>/<field>?digest=...&page=...`，但本轮全树检索 `services packages schemas`，该协议只出现在生成代码，没有 resolver、路由或工具实现。其 `summary` 仅说明对象有多少 key/多少字节，并非内容摘要。此外 marker 引用列表本身超过预算时，`:1612` 提前降级为仅 `{truncated, original_bytes}`，连 digest/ref 都会消失。

影响：bounded input 保住了大小，但无法保证下游依赖信息可恢复读取；页码/引用给出貌似可读的承诺，却没有相应能力。原始 result 仍持久化，不等于运行中的下游 Agent 能按引用读取。

最小修复：为既有持久化 result 增加一个受 workspace/task 权限约束、按 digest 校验的只读字段分页入口，并将它暴露给依赖消费者；marker 始终保留一个短 content_ref 和 digest，页码按需生成，不内联所有 page refs。

可证伪验证：真实消费者只拿受限 bundle 和声明工具，以返回的引用读出最后一页，拼回原始 JSON/文本并验证摘要；覆盖超大对象、Unicode、marker 本身超预算、错误 digest、跨 workspace；若这些当前均可通过，此缺陷即被证伪。现有测试只证明大小和 truncated 标记，未证明可读取。

### 3. [P2] AgentRun 启动后同时计入已用与预留，紧预算下损失可用并发

定位：`C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:160`、`:169`、`:171`；`C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3996`、`:3001`。

触发：关系型 primary；max_total_agent_runs=2，max_concurrency=2，两个独立 queued 节点；第一个节点已启动但尚未结束。

原因：reserve A 后，executeNode 在第一个 await 前将 `dag.budget_usage.agent_runs += 1` 持久化；A 的 reservation 到 executeNode 返回后才 commit。reserve B 因而计算 `used=1 + activeReserved=1 + requested=1 > 2`，拒绝本来合法的第二个并发运行。

影响：紧预算场景退化为串行或降低并发；长节点占槽期间不能及时派发本来能启动的短节点。这里没有声称重复计数会实际超支。

本轮复现：用真实 reservation store + SQLite，按上述持久化顺序操作，输出 `{"secondAdmitted":false,"expectedTotalRuns":2}`，期望第二节点获准的断言失败。

最小修复：在创建 AgentRun 并增加 durable agent_runs 的同一事务中，将 reservation 的 agent_runs 部分转为已消费，不再计入 active reserved；tool/runtime 仍各自按是否计入 durable usage 管理，避免整条提前 release。

可证伪验证：关系型 primary 的完整 runner 下，屏障控制两个无依赖 turn，要求两者均 started 后才放行，max_runs=2 时必须能够到达双 started；第三个节点必须仍被预算拒绝。

### 4. [P2] 预留提交后、节点 generation 落盘前崩溃，会使恢复幂等键永久冲突

定位：`C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:115`、`:137`；`C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2962`、`:2967`、`:3890`。

触发：reserve 的 SQLite 提交成功后，进程在 executeNode 将新 execution_generation 落盘前退出；新 runner 取得 lease，节点仍保留原 generation，因而重用同一个 `node:<id>:generation:<n>` 键。

原因：幂等键历史记录不删除；即使 TTL 已过，reserve 仍先找到旧记录并 `assertSameRequest`，owner 改变即抛 `agent_dag_budget_idempotency_conflict`。若 owner 未变，expired 条目也只返回 null；现有恢复没有为这个尚未进入 running 的节点推进 generation 或接管此键。

影响：少见但真实的崩溃边界可让原本没派发的节点无法通过正常恢复继续；等待 TTL 不解决。

本轮复现：owner1 预留、TTL 到期、owner2 用同键恢复，输出 `{"takeoverAfterExpiry":"agent_dag_budget_idempotency_conflict"}`。该项 store 语义已动态确认；进程级精确 kill 窗口尚未运行。

最小修复：将 generation 的 durable claim 与 reserve 放入同一事务，或在新 fenced owner 恢复时显式区分“未派发且过期”的预留并安全推进 generation；保留已派发/已结算的幂等保护。

可证伪验证：在 reserve 提交后、executeNode 落盘前注入崩溃，启动新进程取得新 fence，等旧 TTL 到期后应只派发一次并完成，不能冲突或永久 budget blocked；同时证明活 owner 的预留不可被接管。

## 本轮验证与边界

现有定向测试：**127/127 通过**（agent-orchestration 111、agent-dag-lease-fencing 13、agent-dag-budget-store 3）。日志：`C:/project/my-mate/tmp/review-current/astra-dag-targeted.log`。测试使用 helper 的随机 case 数据目录及隔离 bootstrap；Provider 均为 fixture。

新增评审复现：`C:/project/my-mate/tmp/review-current/astra-pin-repro.mts` 与 `astra-budget-repro.mts`；两者修正后共同重跑的唯一最终证据为 `C:/project/my-mate/tmp/review-current/astra-final-repros.log`。三个期望修复后行为的断言当前失败，失败证据用于确认缺陷，不计入产品已有 suite 通过率。该最终日志没有 harness/fixture 错误；它明确记录 pin 的完整执行成功与摘要被替换，以及预算的两个 store 层行为。

本轮没有运行全部 npm test、真实 Provider、UI 或线上压力测试。127 项大部分是 file-json fixture；因此通过率不能直接证明关系型 primary 下的预算+恢复+并发组合。尚缺的验证重点：关系型 primary 双节点屏障并发、上述 crash window、压缩引用真实读取，以及多 reviewer 并行/返工与结果摘要变化的交叉测试。除以上四条已具具体证据的问题，不将“缺测试”另列为确定产品缺陷。

预算工作包还有两个待测边界：store 已实现 `renewAgentDagBudgetReservations`，当前 runner 没有调用；runner 的 `.then` 回调中 commit/release 若抛异常，位于其后的 `releaseSlot` 与 `finishWhenDrained` 不会执行。这些是后续故障注入应覆盖的风险，不另计为本轮确证缺陷。原子 reserve 和三个 store 单测不能代替跨进程 reserve→dispatch→usage→settlement 的完整验证。本文编号只用于本次四条发现，不沿用历史报告或后续实施工作包的 P1/P2 编号。

## 竞品定位边界

本轮根评审代理实际读取的官方/本地资料显示：Codex Subagents 文档覆盖并行委派、续发/等待/关闭及沙盒继承；Hermes Architecture 强调 CLI/Gateway/ACP 共享 AIAgent 与统一 Provider resolver；DeepSeek 本地会话设计强调 append-only log 重建模型输入，subagent 设计要求 capability mismatch 在 start 前拒绝，README 标注 developer preview。以上不构成三者生产成熟度评分依据。

My Mate 已有更显式的 DAG、review/rework、预算与 lease 治理实现，但必须先把结果 pin、压缩可读性、预算/恢复事务边界闭合，才能将“功能比文档丰富”转化成可验证的可靠性优势。
