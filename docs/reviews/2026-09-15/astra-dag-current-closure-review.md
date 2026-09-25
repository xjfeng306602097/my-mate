# Multiple Agent / DAG 收束后独立复核

复核者：GPT-6 Astra。目录沿用 2026-09-15，执行跨至 Asia/Shanghai 2026-09-16。对象为 Terra S3–S6 收束后的当前脏工作树，不是已安装 Desktop 包。未修改产品源码、真实数据或 Provider。采用 ponytail 原则追踪现有调用链，修复建议限于现有边界。源码指纹：[closure-dag-source.json](C:/project/my-mate/tmp/review-current/closure-dag-source.json)。

**Multiple Agent：实现 7.4/10，验证 6.8/10；DAG：实现 7.3/10，验证 6.8/10。** ±0.5 工程判断误差；4=主路径，6=定向恢复验证，8=跨入口/跨进程组合充分验证，10=长期生产及可重复比较基准。新协议和预算补丁有实质改善，但两个可达残留使“全面闭合”仍不成立。

## 确证残留

### C1 [P1] Worker 能力检查误拦截不调用模型的依赖型控制节点

定位：[agent-dag-runner.ts:3843](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3843)，对照 [human_gate:3874](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3874)、[纯控制分支:3891](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3891) 及 [Worker 声明:498](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:498)。

触发：使用 `dependency_result_reader=false` 的 Worker dispatcher，纯控制 `end → end`，工具策略未显式 deny reader。当前 gate 在判断是否需要 Agent 执行之前，只按 `depends_on.length` 抛 `agent_dependency_result_reader_capability_unavailable`。本轮通过完整 `runner.run()` 确认拒绝，`providerDispatches=0`。join/combine、condition、fanout、human_gate 等带依赖控制节点也落入同一前置分支；本轮动态只跑 end。

影响：即使输入很小、没有任何 Provider 请求，也不能完成这类图。该问题是控制节点可用性回归；不能用“Worker 大结果读取尚未实现”的安全边界解释它。真正需要分页的 Worker Agent 节点提前拒绝属于 fail-closed，避免静默消费截断输入，但仍是当前产品支持缺口。现在所有未 deny reader 的依赖 Agent 节点都拒绝，并非仅大结果。

最小修复：将 dispatcher reader 能力要求限制到确实走 Agent 执行且需要该输入通道的路径；纯控制节点继续由 Control Plane 执行。若要支持 Worker 依赖 Agent，必须实现受 pin 约束的读取桥接，不能仅把 capability 改为 true。

验收：Worker dispatcher 下 end/join/condition/human_gate 无 Provider 正常执行；大结果 Agent 路径在桥接缺失时显式拒绝，桥接具备后用实际 schema 和跨进程读取证明 pin 一致。

### C2 [P2] 已派发 reservation 在 owner 崩溃后永久保留，重试仍可被旧额度阻塞

定位：[回收只处理未派发:141](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:141)、[活动 tool 额度求和:201](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:201)、[只有 expired/未派发可接管:210](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:210)、[恢复重排:1291](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:1291)、[新 generation 预留:2909](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2909)。

触发：reservation 已标 dispatched，旧 owner 在结算前退出；恢复将 node 重新 queued，后续采用 generation+1。旧 reservation 永不 TTL expire，commit/release 仍要求旧 owner；生产代码中没有恢复时结算这些旧记录的调用。新 generation 仍把其 reserved_tool_rounds 计入活动额度。

真实 SQLite 隔离复现：max runs=3、tool limit=4，旧 run 的持久实际 tool rounds=0、reserved=4；一天后 reclaim=0，新 owner generation2 请求4轮仍被拒绝。即使有较宽额度，后续多个中断也会积累保留值。没有证据表明超支或重复副作用；本项是容量泄漏与恢复活性缺陷。复现为 store 与生产恢复调用链核验，未声称做了精确进程 kill。

最小修复：在新 fenced recovery owner 确认旧 run 结束/失败并归并持久 usage 后，原子关闭旧 generation 的 dispatched reservation，再准入新 generation。未知副作用/未知 usage 要有显式保守状态与解除规则，不应无期限以“活动运行”占额。不能简单对所有 dispatched 记录按时间删除。

验收：派发后和 usage 持久化后分别 kill，换 owner/fence，在紧预算下恢复且旧额度只结算一次；活 owner 的 reservation 不可被夺取，未知副作用继续遵守 checkpoint 回执规则。

## 本次确认改善及历史基线

| 项目 | 当前结论与证据 |
|---|---|
| S3 大字段引用 | [runner:1538](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1538) 改为短 content_ref，不枚举全部页；最低字段预算512，必要身份装不下显式 input_budget_exceeded。本轮1,000,017字节中文/emoji由真实 runner 子会话经公开工具读123页，完整拼回 canonical JSON；独立1MB ASCII marker 保留 digest/ref。 |
| S4 reader 完整 pin | [reader:83](C:/project/my-mate/services/control-plane/src/agent-dependency-result-reader.ts:83) 复用 [binding validator:27](C:/project/my-mate/services/control-plane/src/dependency-result-content.ts:27)。本轮 R2 使用不同 agent_run_id 并断言 result_id 不同，正确字段digest也被拒绝；错digest、跨workspace均拒绝。历史 snapshot-reader 复用同run的结果不能沿用为缺陷证据。 |
| 缺pin/被篡改pin | 定向测试通过：缺pin只有显式 migration mode可放行，payload digest变更拒绝。既有 binding 不被执行入口重写的修复仍在；本轮未重新运行此前 bad-pin完整runner脚本。validator对历史缺省字段仍宽容，不等于所有旧数据都已迁移为完整pin。 |
| S5 run重复计数 | [budget:200](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:200) 对 dispatched 的 reserved_agent_runs不重复计数；[runner:3960](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3960) 持久run/usage后标dispatch。当前SQLite store两run容量成立，第三个拒绝。尚未完成完整relational-primary runner双started屏障。 |
| S6 reserve后、generation前崩溃 | 当前 expired+undispatched 同形请求可换owner重新准入；旧owner冲突仍拒绝。state读取、durable reconcile、TTL回收、形状/容量检查均在 reclaim返回前执行，主审此前发现的绕过已修。精确kill窗口未跑，因此称store闭合，不称全部重启闭合；C2是另一窗口。 |
| settlement / scheduleNext | 成功与失败结算都有catch，releaseSlot后stopPool/drain；scheduleNext的初始入口及then回调入口均catch，内部递归抛错向这些catch传播。未找到此前那条未经处理的throw路径。未做commit/release异常注入，不能外推所有I/O故障。 |
| heartbeat | [runner:2647](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2647) 已接入续预算；store要求同owner仍有active lease。源码闭合此前“只有API无人调用”，没有本轮TTL跨界动态证据。 |
| 原基线：review/rework | 本轮完整runner通过parallel两个target拒绝→返工→重新绑定→接受，以及下游join重新绑定。保留原能力，无需重写。 |
| 原基线：file-json租约原子性 | [lease-store:42](C:/project/my-mate/services/control-plane/src/agent-dag-lease-store.ts:42) 使用SQLite sidecar协调，已非旧read/delete/create实现。本轮未重跑双进程lease race，跨进程结论依赖既有证据。 |
| 原基线：预算恰好耗尽仍完成 | [runner:3059](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3059) 的terminal预算门禁只阻塞未完成工作。静态核验，未将旧测试通过数计成本轮结果。 |
| 原基线：终态事件fence | **不能宣称闭合**。 [runner:2581](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2581) 的terminal fast path仍在获取lease前补写事件且不带fence；[event-store:251](C:/project/my-mate/services/control-plane/src/agent-dag-event-store.ts:251) 仅在调用者传入fence时校验。不同进程在旧终态读取与事件追加间重试/恢复，仍有旧终态事件后到的静态竞态；本轮未作该窗口交错/kill实验。应在同一fenced事务读取当前终态并补事件，验收暂停旧reader、由新owner恢复后再继续旧append，旧事件不得成为新状态的终态事实。 |

## 多 Agent 与支持边界

子会话、父任务、角色、深度、权限交集、并行batch、review/rework以及取消级联是真实产品能力。本轮角色/深度/预算/权限继承测试通过。任务树预算应明确为**每 DAG**：子 DAG继承policy值，reservation按dag_id求和，并不共享整棵树总账；不能对用户承诺根任务总成本上限。已有深度/派生规模限制降低失控风险，但不等价于总成本硬上限。

[conversation-provider.ts:3098](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:3098) 在active Skill投影时保留ceiling内reader，另一个投影入口也保留它。此次成功reader验证走in-process fixture，没有active Skill实际Provider请求或native Worker桥接。typed output、review结果来源、依赖版本、工具能力应继续由相同协议定义；不要因工具已出现在runner allowedTools便声称所有入口可用。

## 本轮执行证据与缺口

| 证据 | 结果与边界 |
|---|---|
| [closure-dag-reader.log](C:/project/my-mate/tmp/review-current/closure-dag-reader.log) | 3/3：一个明确断言当前control误拦，两个断言修复后的reader/marker正确行为。沿用了旧标题“huge field loses read capability”，但实际断言为digest/ref存在，不能按标题理解为仍丢引用。 |
| [closure-dag-budget.log](C:/project/my-mate/tmp/review-current/closure-dag-budget.log) | 6/6：既有5个预算正确行为，以及1个断言当前已派发额度泄漏。不是6个产品正确性通过。 |
| [closure-dag-focused.log](C:/project/my-mate/tmp/review-current/closure-dag-focused.log) | 7/7：显式input超预算、权限继承、缺pin/坏digest、Direct human gate、parallel review及join rework。隔离副本提取相同测试体；首次提取重复helper导致语法失败，修正临时脚本后重跑通过。 |
| 主审共享检查 | 当前CP tsc通过；app/dispatcher/reviewer关系化12项11过1失败：dispatcher旧deepEqual漏dependency_result_reader字段，为测试门禁未更新，不是运行时错误。未由本子审重复运行。 |

脚本均在 `tmp/review-current/closure-dag-*.ts`；单进程TypeScript loader规避测试子进程环境限制。runner fixture数据路径通过loader移到 `tmp/review-current/closure-cases`；SQLite store fixture为系统随机临时目录。没有full app E2E、真实Provider、真实容器、精确reserve窗口kill、紧预算relational runner屏障、长期压力或竞品对照实验。没有用旧127项通过数冒充当前证据。

最终验收应先覆盖C1/C2及上述缺失故障窗口，再跑自然语言Proposal→确认→并行→review返工→唯一终态的最终安装包路径。Codex/Hermes/DeepSeek在此仅可提供设计参照；本轮没有同任务同模型基准，不提供竞品数字评分或“已超过竞品”的结论。
