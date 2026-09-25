# My Mate 当前架构复评与后续落地清单

评审日期：2026-09-15。对象：`C:/project/my-mate` 当前工作树，HEAD `363a6c6c594deb71c8d04a3ef3e9a838d76560fa`，评审开始时 747 个 dirty entries。评分包括未提交实现，不能外推为已发布安装包的能力。源码指纹见同目录 `current-review-source-snapshot.json`。

## 评审结论

**My Mate 已具备真正 Agent Harness 的架构组成，尤其是结构化 DAG、审核返工、结果绑定、租约 fencing 和 Memory 治理。但当前工程成熟度约为 6.6/10，仍不适合宣称已达到参照框架成熟能力的同等可靠性。**

前一轮修复有效：Direct loop 的完成契约、总 token 核算、压缩上下文恢复，以及子 Session workspace、Agent Memory 约束、Reviewer 关系型写回等，已经有实际实现和定向证据。这次发现的问题位于更下游的原生 Worker 适配、共享工作区产物归属、Reviewer 输入和 UI 异步状态所有权。继续增加 Agent 类型或 DAG 节点种类，不会解决这些问题。

Codex、Hermes 和 DeepSeek Harness 不是同一条成熟度刻度。Codex 的产品与 app-server 协议、Hermes 的通用 Agent 运行时、DeepSeek Harness 的可组合事件架构各有侧重；所读 DeepSeek README 还明确标注 developer preview。因此本报告对 My Mate 进行证据约束的工程评分，以三者的具体机制作为对照，不编造三者的线上成功率或统一性能名次。

## 评审方法与独立性

本轮最终已完成三位 `gpt-6-astra` 的定向独立复核：

| Reviewer | 范围 | 独立评分 | 报告 |
|---|---|---|---|
| Astra loop | Direct / native Worker / 恢复合同 | loop/Worker 6.5；细分 Direct 7.5、native Worker 5.5、共享控制外壳 7.0 | [独立报告](./astra-loop-validation.md) |
| Astra DAG | Multiple Agent / DAG / 结果验收 | Multiple Agent 7.0、DAG 7.0 | [独立报告](./astra-dag-validation.md) |
| Astra Memory/UI | Memory / Skill/Plugin / UI | Memory 6.0、Skill/Plugin 7.5、UI 5.5 | [独立报告](./astra-memory-ui-validation.md) |

这三次复核基于已有候选清单，各自核对当前源码、日志、触发范围并给出领域分数，属于定向复核，不是三次全仓盲审。总分采用下表权重由主评审统合；恢复/事件一致性的 6.0 为主评审跨领域判断，**不是三个全项目总分的平均值**。更早一次被模型服务中断的 [Astra 支持架构记录](./current-astra-support.md) 保留作历史草稿，不能替代这三份已完成的报告。

主评审核对关键调用链并验证原 snapshot 的 14 个文件指纹仍一致，保留本地假 Provider、隔离 SQLite 与同日打包 UI 回归证据；新增真实前端函数的四路径纯内存重放。Astra loop 另执行生产 adapter/SDK Harness 的进程内检查；完整 Harness 重跑因本地子进程 `EPERM` 未完成，未算作产品失败或通过。没有修改产品实现或用户 Provider 配置，没有重新执行整套生产 UI E2E。当前复核指纹与完成状态见 [复核记录](./current-review-validation.json)。

评分锚点：0 无实现；4 主路径可用；6 有恢复结构和定向验证；8 跨入口、协议、进程证据充分；10 有持续生产数据与可重复对比基准。分数是工程判断，约有 ±0.5 的不确定度，不代表任务完成率。

| 领域 | 权重 | 当前评分 | 判断 |
|---|---:|---:|---|
| Agent loop / Provider | 25% | 6.5 | Direct 7.5、native Worker 5.5；不能将两条路径视为同等成熟 |
| Multiple Agent | 15% | 7.0 | 子 Session、绑定、并发、取消与恢复真实存在；产物责任和树级预算仍需收敛 |
| DAG / Workflow | 20% | 7.0 | typed dependency、pin、rework、fencing 较强；恰好到预算的终态与产物验收存在缺陷 |
| Memory | 10% | 6.0 | 治理与 scope 改善；关系主存储检索、缓存时效及审计事务未闭合 |
| Skill / Plugin | 10% | 7.5 | manifest、digest、注册回滚、执行边界与继承 scope 有实现和定向测试 |
| 恢复 / 事件一致性 | 10% | 6.0 | 控制面恢复覆盖较好；原生执行证据漏记会削弱恢复保证 |
| 产品集成 / 生产验收 | 10% | 5.5 | 实际桌面回归仍失败，完整 UI + 真实 Provider + Worker 长跑未闭环 |
| **加权总分** | **100%** | **6.6** | **加权值 6.575，四舍五入；架构较完整，跨边界正确性和可交付证据不足** |

历史 6.8 分和本轮初评 6.7 分的范围与复核深度不同；最终 6.6 分采用已完成领域复核的评分，不能把这些小数差异解释为产品退步。各分数约有 ±0.5 的不确定度，缺陷和验收证据比小数排名更有意义。

## 当前实现的核心结构

```mermaid
flowchart LR
  UI[Studio / Desktop] --> API[Gateway / Control Plane]
  API --> Turn["Conversation Turn<br/>Session lease / cancellation"]
  API --> Proposal[Proposal / confirmation]
  Proposal --> DAG["Agent DAG<br/>dependencies / review / rework"]
  DAG --> Child[Child Session / binding]
  Child --> Turn
  Turn --> Direct["Direct Provider loop<br/>stream / non-stream"]
  Turn --> Worker[Worker dispatcher / Hub]
  Worker --> Native[Native harness / adapter]
  Direct --> State[Results / checkpoints / evidence]
  Native --> State
  State --> DAG
  State --> Projection[Task / timeline projections]
  Projection --> UI
```

交互任务和 DAG 子任务已复用 `streamSessionConversationTurn` 的 Session lease、取消和回调 fencing 外壳：[app.ts](C:/project/my-mate/services/control-plane/src/app.ts:10011)。但内部仍按持久 `execution_boundary` 分到 Direct 或 Worker；Direct 自身保留流式与非流式 loop。DAG 的默认执行边界仍是 `control-plane-in-process`，Worker 是可配置分支：[config.ts](C:/project/my-mate/services/control-plane/src/config.ts:323)。因此 **R1/R2/R7 影响对应 native Worker 路径，不能外推为每个普通 Direct 会话都会出现同样错误**。

这里的主要问题是：相同的“完成、工具已执行、预算耗尽、恢复”在分支内部仍有不同解释。应先统一这些可验证的合同，再考虑合并 loop；无需为此推翻已有 DAG 控制面。Memory 和 Skill/Plugin 是运行时依赖，具体能力与约束必须在各执行边界分别验收，不能由一个分支通过推导另一个也通过。

## 与参照架构的具体差距

| 维度 | Codex 公开机制 | Hermes 公开机制 | DeepSeek 本地源码/文档 | My Mate 当前判断 |
|---|---|---|---|---|
| Agent loop | Thread / Turn / Item；明确 start、steer、interrupt 和终态事件 | 多入口复用 AIAgent，loop 负责工具、重试、压缩和持久化 | turn/step/tool 日志与可替换 loop，模型历史从 log 派生 | Direct 较完整；流式、非流式与外部 Worker 分支仍各自维护行为 |
| 多 Agent | 并行委派、结果汇总、后续指令、继承沙盒 | 独立 subagent 与共享 Agent 核心 | 可替换 subagent provider capability | binding / parent-child / DAG 治理丰富，但共享产物归属会虚报完成 |
| DAG | 所读资料不足以断言有与 My Mate 等价的严格 DAG/rework 协议 | 所读资料重点是会话、委派和后台任务 | 核心重点是 Session truth 与能力组合 | 是 My Mate 值得保留的优势；有 DAG 不等于每条终态和验收路径正确 |
| 长任务恢复 | 可读、续跑、分叉线程，取消有明确 interrupted 状态 | 压缩、SQLite session lineage、入口统一 | append-only events、Surface、compaction 事件与可重建上下文 | checkpoint/fencing 已改善，仍需完整 native effect journal 与统一终态判定 |
| Memory | 本次公开资料不足以审计内部长期 Memory 实现 | Memory provider 与 Context engine 可替换且分别单选 | Session/context 真相强；不等同于完整长期事实治理 | 一方治理更细，但 canonical、检索和 evidence 尚未统一 |
| 扩展 | Skills、MCP、审批与配置继承 | tools/hooks/commands 注册，Memory/Context 生命周期 | Cordis service/event/effect；卸载撤销注册 | 边界已有基础；需要验证跨 runtime 能力矩阵，而非继续堆接口 |

最值得借鉴的是：Codex 的明确事件/终态协议，Hermes 的多入口统一核心和 provider 生命周期，DeepSeek 的“模型可见内容必须能从记录重建”。不建议照搬所有插件化结构或重写为另一个框架。

## 已确认的实现问题

### R1 · P1：Codex native Worker 的部分失败终态被判成成功

- 位置：[codex-appserver.ts](C:/project/my-mate/services/runtime-worker/src/harness/codex-appserver.ts:85)、[codex adapter](C:/project/my-mate/services/runtime-worker/src/provider-adapters/codex.ts:159)、[agent-result.ts](C:/project/my-mate/services/runtime-worker/src/harness/agent-result.ts:74)。
- 触发：app-server 发出 `turn/completed`，但 `turn.status` 为 `failed`，此前已有部分文本，且没有独立的已识别 error event、本地 AbortSignal 也未取消。Harness 只按通知名称结束循环，adapter 把失败状态留在普通 payload 中，没有转为错误；非空文本随后生成 `completed` report 和 success handoff。已识别 error 或本地取消仍会抛错，不是所有失败/取消都误判。
- 本轮复现：`nativeTerminal.status=failed`，最终 `report=completed`。官方文档也明确 cancellation 会通过 `turn/completed` 返回 interrupted，不能把事件名当成功。
- 修复：采用类型化 terminal outcome，显式区分 completed、failed、interrupted、incomplete；保留 partial output，但不得生成成功交接。对所支持 app-server 版本生成 schema 并校验握手、字段与终态。
- 验收：实际 Harness → Worker → Hub → checkpoint → DAG 全链路，在 failed/interrupted 带部分文本时均不能显示成功。

### R2 · P1：原生文件修改没有进入 Worker 恢复证据

- 位置：[codex adapter](C:/project/my-mate/services/runtime-worker/src/provider-adapters/codex.ts:84)、[恢复读取](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:129)。
- 触发：原生 `fileChange` 的 started/completed 不在 adapter 的已识别 item 类型中。恢复侧只读取持久 `tool_call/tool_result`。
- 本轮复现：fixture 发出完整 fileChange，规范化工具证据数量为 0。没有实测真实文件被重复修改；已证明的是副作用证据缺口及相应 gate 的输入缺失。
- 修复：原生 command/file-change/MCP 均映射到统一 effect record；未知执行 item 应保守保留为待核验，不能静默丢弃。记录 call id、路径、前后摘要、完成/不确定状态。
- 验收：文件已变更后中断、重启，能够识别已有修改；未知执行结果进入人工核验，不能自动当作没有副作用再跑。

### R3 · P1：DAG 把其他节点的共享工作区产物记到当前节点名下

- 位置：[workspaceFileArtifacts](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:276)，尤其第 299–310 行的两种证据合并。
- 触发：先遍历整个 owner sandbox diff，把所有 added/modified 文件标为当前 `producer_agent_run_id`；后面才检查 path claim 的节点归属，且相同路径已经被 seen 去重。
- 本轮复现：节点 A 写 `shared.txt`，节点 B 只返回文本；B 的 result 仍带同一文件、producer 是 B，B 的 expected artifact 检查通过。
- 修复：产物分为“本节点产生”与“显式依赖引用”；不能为共享文件重写 producer。优先使用权威 claim/Action lineage；命令写入使用节点执行前后差异或独立输出目录证明归属。
- 验收：A 的文件不会满足 B 的“由 B 产生”契约；显式复用 A 时保留 A 的 producer/result/version；并行写、同内容重写和重启后仍成立。

### R4 · P1：后台任务完成仍会抢回新任务草稿

- 位置：[发送完成后的 refresh](C:/project/my-mate/apps/studio/src/app.js:13174)、[loader 重设选择](C:/project/my-mate/apps/studio/src/app.js:10417)。
- 触发：A 在后台执行，用户 New task 并输入 B；A 的 `sendConversationSocketTurn` resolve 后，无条件调用 `loadSessionWorkspace(A,false)`。这个调用没有新加的 `requiresSelectedSession`，随后把选择设回 A。
- 证据：[打包 UI 回归日志](C:/project/my-mate/tmp/desktop-harness-acceptance/draft-regression.log)。相关单测只覆盖 scheduled refresh；没有覆盖 send promise 的后续 refresh。当前源码与该测试安装包的差异仅为 Memory loader/连接错误处理，相关发送路径未变化。
- 影响范围：该 UI 日志在选择/URL 断言处失败，尚未执行后面的 composer 内容断言；已证实跳回旧任务，未证实草稿文本实际被删除。
- 同类分支：[resumeLatestTaskInstruction](C:/project/my-mate/apps/studio/src/app.js:13425) 的完成和错误路径也无条件刷新 Session，finally 清理全局 planning；这是静态确认的同类风险，尚未跑该分支的实际切任务 UI 复现。
- 修复：统一 async UI ownership，按 session + request/selection generation 决定是否能改当前视图；后台只更新任务实体、列表和通知。
- 验收：A 完成/失败/取消，B 草稿、所选项目和 URL 不变；B 已发送时 A 的 finally 也不能清除 B 的 running 状态。必须通过实际打开应用的操作链。

### R5 · P1（配置条件）：缺失内部认证密钥时，签名身份路径未拒绝请求

- 位置：[request-security.ts](C:/project/my-mate/services/control-plane/src/request-security.ts:71)、[API 入口](C:/project/my-mate/services/control-plane/src/app.ts:4275)、[默认配置](C:/project/my-mate/services/control-plane/src/config.ts:303)。
- 静态复核：无头请求会遵守 development opt-in，但带签名上下文的请求在 secret 为空时仍进入签名验证；关闭 development identity 没有关闭这个分支。
- 影响条件：内部 secret 缺失且 Control Plane 可被不可信客户端访问。默认 bind 为 loopback；本轮没有证明用户正在运行的 Desktop 或生产部署满足该暴露条件。
- 修复：缺密钥时 trusted identity 分支 fail closed；部署启动检查必需配置；显式开发模式单独处理。验收覆盖空配置、错误配置、正常 gateway 身份与已撤销 membership。

### R6 · P2：DAG 恰好用完预算且已完成，仍进入 waiting_human

- 位置：[预算分支](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2664)、[最终状态](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2738)。
- 本轮复现：一个节点、`max_total_agent_runs=1`，节点 completed，DAG 却 waiting_human，reason 声称仍有未完成工作。
- 修复：先判断是否还有必须执行的工作，再决定预算是否阻塞下一步；已满足完成契约的终态不能被“正好到上限”覆盖。
- 验收：run/tool/runtime 各自覆盖小于、等于、超过边界；剩余工作与无剩余工作分别断言，不能只把所有 `>=` 改为 `>`。

### R7 · P2：Worker 只携带预算字段，原生 Harness 不消费它们

- 位置：[Worker envelope](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:247)、[Claude SDK maxTurns](C:/project/my-mate/services/runtime-worker/src/harness/claude-agent-sdk.ts:111)。Codex app-server 分支同样没有对应 tool budget 消费。
- 本轮 Harness 层复现：payload `max_tool_rounds=1, accumulated_tool_rounds=1`，SDK 仍被调用且 maxTurns=8。该检查证明预算没有落到 Harness，不能据此声称外部模型真的执行了 8 次工具。
- 修复：为当前 attempt 计算剩余额度，并在模型/tool admission 层强制执行；maxTurns 与工具次数不是同一指标，不能仅设置一个同名数字。结果必须归一化为明确的预算终止。
- 验收：相同预算 fixture 在 Direct、Claude Worker、Codex Worker 中产生一致的允许/拒绝行为及最终状态。

### R8 · P1（关系主存储切换）：Memory 详情可读，检索却仍依赖兼容镜像

- 位置：[rawMemories](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:164)、[visibleRecords](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:263)、[listMemories 主存储读取](C:/project/my-mate/services/control-plane/src/memory-store.ts:380)。
- 本轮复现：切到 relational_primary 后只移除隔离数据的兼容 Memory 镜像；`getMemory` 可读原记录，但 fresh retrieval 为 0 hits。索引重建也使用 rawMemories，不能靠 rebuild 恢复。
- 修复：检索、索引 rebuild、fresh visibility 都通过统一 canonical reader；兼容镜像只用于迁移/导出。
- 验收：移除全部兼容 Memory 镜像后，详情、搜索、自动 recall、索引 rebuild、重启一致，且保留 workspace/Agent 过滤。

### R9 · P2：Memory 缓存命中绕过时效重验

- 位置：[searchMemoryRetrievalCached](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:492)。
- 本轮复现：Memory 已过 expires_at，60 秒缓存仍返回 1 hit，fresh search 返回 0。跨进程修改不能推进本进程 generation，也是静态确认的同类失效缺口。
- 修复：命中时重验 canonical 可见性/有效期；引入可跨进程读取的版本水位，或在当前规模先关闭结果缓存。不要让优化跳过权限/生命周期判定。
- 验收：过期、删除、敏感度/scope 更新、另一进程修改，均不会继续注入旧 Memory。

### R10 · P2：Memory 审计虽被称为 canonical，但事实与事件不原子

- 位置：[memory mutation](C:/project/my-mate/services/control-plane/src/memory-store.ts:253)、[lifecycle append](C:/project/my-mate/services/control-plane/src/memory-lifecycle-events.ts:30)。
- 静态确认：事实/版本先写，生命周期事件随后独立写入，所有事件异常被吞掉。当前可读事实不等于能从事件重建事实。本轮没有运行磁盘故障注入。
- 修复：关系主存储下 mutation + version + lifecycle event 同事务；兼容 journal 使用可重试导出。对其他 backend 定义持久补偿记录和可见失败状态。
- 验收：分别在 canonical/event/export 位置注入失败，状态要么未提交，要么有可恢复且可观测的记录，不允许无声缺失审计。

### R11 · P2：Reviewer 仍绕开依赖结果的大小和版本边界

- 位置：[reviewerEvidenceBundle](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1245)、[普通依赖 bundle](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1440)、[Reviewer 输入组装](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3758)、[审核写回选择 latest](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:828)。
- 静态确认：普通依赖读取 pinned result 且有 32 KiB 总上限；Reviewer 单独遍历所有上游，取 latest result 和全部 action 列表，只做局部深度/字符串截断，未使用同一总量上限或同一绑定。Reviewer 验证写回也按 task 的 latest result 选择目标。
- 风险：大量上游/action 会膨胀输入；中断恢复或并发结果变更时，Reviewer 所见/已绑定/最终审核的 result id 可能不一致。本轮未构造完整并发误审核实例，因此不写成已发生事故。
- 修复：Reviewer 复用 pinned、bounded bundle，补充的 evidence 通过 ID 按需读取；持久保存 review input digest/result ids，写回只允许对应的明确 result id。
- 验收：大输入、Reviewer 中断重启、上游新版本与显式 rework，核对模型所见、pin 和 verification target 三者一致。

### R12 · P2：“继续任务”收尾时引用越域变量，导致前端异常

- 位置：[requestId 声明](C:/project/my-mate/apps/studio/src/app.js:13449)、[finally 引用](C:/project/my-mate/apps/studio/src/app.js:13484)。
- 触发：`resumeLatestTaskInstruction` 存在 Session 并进入 try/finally；`requestId` 只在 try 块中声明，finally 访问不到。
- 本轮复现：从当前 app.js 提取真实函数，用纯内存 transport/loader stub 分别执行发送成功、发送失败、无模型、gate 已处理四条路径，均得到 `ReferenceError: requestId is not defined`。Astra 和主评审分别重放；[主评审脚本](C:/project/my-mate/tmp/re-review-ui-current/check-resume.mjs) 与 [结果](C:/project/my-mate/tmp/re-review-ui-current/result.log) 可复核。不是完整桌面 E2E。
- 影响：函数 Promise 被拒绝，finally 后续 stream 清理及 render 被跳过；后端可能已经收到继续请求，不能据此前端异常判断 Provider 没有执行。
- 修复与验收：request identity 放到共同可见的函数作用域，结合 R4 统一 session/request 所有权；实际调用四条函数路径，再在应用中操作继续、切任务和后台完成。

## 架构债务：后续优化，不应混成已复现缺陷

1. **多条执行路径仍要共同维护正确性。** `conversation-provider.ts` 两个入口约 5,105 行，DAG runner 约 4,546 行；Control Plane app 约 25,665 行、Studio app 约 26,553 行。行数不是缺陷，但本轮的 sibling-path 漏修说明 ownership 边界不清。先提取 terminal outcome、effect journal、budget admission、context snapshot 的共享合同，再渐进收敛实现。
2. **父子 DAG 的预算目前以 DAG 为单位。** `reconcileAgentDagUsage` 仅计当前 dag_id 的 AgentRuns；depth bound 不等于树级成本上限。应明确对用户承诺的是 per-DAG 还是整个任务树预算，再实现共享 reservation/settlement；本轮未跑嵌套成本压力基准。
3. **Memory funnel 能解释流程，尚不能证明有用。** recall 注入与 user selection 不等于模型使用了事实。[funnel 实现](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:166) 只读取同一 Session 的 contexts/feedback，不统计 A 产生的 Memory 在新任务 B 的复用；[现有测试](C:/project/my-mate/services/control-plane/test/memory-funnel.test.ts:57) 手动注入 automaticEntries，验证的是投影，并非真实检索的准确率/召回率。需要跨任务固定语料的准确率、召回率、错误事实率、额外延迟和任务收益；不要沿用八月旧数据当当前效果。
4. **验收应覆盖边界，不只覆盖类。** Worker dispatch 被 mock 的 app 测试 + 单独 WebSocket 测试，不能自动组成完整生产链路。fixture 若跳过确认 Proposal，也不能证明 UI 编排可用。Studio 的部分回归只匹配函数源码字符串，不能替代实际调用异步函数、点击按钮和验证状态所有权。
5. **架构入口文档需要随实现更新。** [最初总体架构](C:/project/my-mate/docs/01-my-mate-overall-architecture.md:7) 仍以 OpenClaw 为唯一内核，并写着不重写 Agent Runtime；当前已有自有 Direct loop 和多种 native Worker harness。它可保留为历史设计，但不应继续当作当前运行结构的权威说明。

## 后续落地顺序与分工

这是可执行 backlog，本轮没有开始这些实现。每包必须先补能暴露原问题的行为检查，再实现，再由独立 reviewer 审核。

| 顺序 | 工作包 | 覆盖问题 | 建议独立负责范围 | 退出条件 |
|---|---|---|---|---|
| 1 | Worker 协议与执行证据 | R1、R2、R7 | runtime-worker adapters/harness + CP Worker turn | 原生 failed/interrupted、file changes、预算耗尽全链路一致 |
| 2 | DAG 结果与完成合同 | R3、R6、R11 | runner、result verification、依赖证据 | 无错领产物；精确配额能结束；Reviewer ID/大小一致 |
| 3 | 任务视图与继续入口 | R4、R12 | Studio task/session 状态与实际 UI 用例 | 继续入口无异常；New task 草稿、项目、并发状态不被后台回包覆盖 |
| 4 | Memory canonical 与缓存 | R8、R9、R10 | Memory reader/index/lifecycle transaction | 无镜像检索与重启通过；过期/撤权无陈旧召回；审计无静默缺失 |
| 并行前置 | 部署认证配置 | R5 | config/request-security/启动验收 | 缺密钥 fail closed；受信 Gateway 正常工作 |
| 5 | 统一合同，控制复杂度 | 上述四包稳定后 | loop/Worker 共用合同；树级预算 | 同一行为矩阵在各 runtime 通过，减少重复分支 |
| 6 | 生产验收门禁 | 所有包 | 独立 E2E Agent；主负责人验收 | 下面的完整应用矩阵通过并与最终包指纹一致 |

实现可以由不同 Terra Agent 分包；DAG 包内涉及同一 runner 文件的任务应由单个 owner 顺序提交，避免并行覆盖。主负责人持有跨包合同和最终验收，不以各子任务“已完成”代替产品通过。

## 生产验收矩阵

| 场景 | 当前证据 | 达到下一成熟度门槛还需什么 |
|---|---|---|
| Direct loop completion/budget/context | 既有 loop 35/35、checkpoint/恢复定向日志 | 本次 Native runtime 同合同矩阵 |
| DAG 多进程/重启 | 既有 file-json/SQLite/relational-primary restart 4/4 | 含真实 Worker native file effect 的应用进程重启 |
| Worker Hub / 恢复 | 既有 CP acceptance 48/48、Harness 15/15；本轮额外复现协议缺陷 | 完整 Worker→Hub→UI，真实 transport + 原生协议失败注入 |
| 多任务 UI | 打包应用 draft regression 失败 | A/B 并发、cancel-one、draft preservation、workspace placement |
| DAG UI | 旧 fixture 直建 DAG 缺确认 Proposal；不能算产品成功或产品缺陷 | UI 生成/确认 Proposal→并行节点→join→reject/rework→accepted |
| Memory UI / 关系存储 | 路由和 loader 已补；本轮发现无镜像 retrieval 失败 | candidate→review→commit→新任务 recall，UI 和持久记录一致 |
| 安装包一致性 | 同日包曾复制更新 Studio 进行调试 | 最终重新构建并记录源码/runtime/安装包 hash |
| Native folder picker | 未通过真实验收，使用预置测试目录 | 单独实际选择目录、取消、无权限目录验收 |
| 外部 Provider | 本轮未调用；旧通过日志主要为 deterministic fixture | 固定版本 Provider/model 的文本、工具、失败、取消、长任务实测，凭据保持隔离 |

## 本轮新增可复核证据

- [Worker 本地 native fixture](C:/project/my-mate/tmp/re-review-loop-astra-native/check.mjs) 与 [结果](C:/project/my-mate/tmp/re-review-loop-astra-native/result.log)：failed→completed、fileChange 零工具证据、SDK 未消费预算。这些脚本以“成功复现现有缺陷”为断言，exit 0 不表示产品通过。
- [DAG 隔离 fixture](C:/project/my-mate/tmp/re-review-dag-20260915/probe.mts) 与 [结果](C:/project/my-mate/tmp/re-review-dag-20260915/result.log)：精确预算 waiting_human、B 错领 A 产物。该脚本打印状态，没有行为断言；结论来自输出中的状态、producer 和 completion contract，exit 0 只表示脚本正常结束。
- [Memory 隔离 fixture](C:/project/my-mate/tmp/re-review-memory-current/check.mjs) 与 [结果](C:/project/my-mate/tmp/re-review-memory-current/result.log)：expired cached=1/fresh=0；canonical 可读而无镜像 retrieval=0。
- [既有打包 UI 回归失败](C:/project/my-mate/tmp/desktop-harness-acceptance/draft-regression.log)。本轮静态核对完成回调与 loader，未将这个失败改写为“已修复”。
- [Astra 进程内 Worker 检查](C:/project/my-mate/tmp/astra-loop-validation-20260915/inprocess-check.mjs) 与 [结果](C:/project/my-mate/tmp/astra-loop-validation-20260915/inprocess-result.log)：覆盖 failed、interrupted、fileChange 和已耗尽预算；以断言当前缺陷为目标，不是修复验收。
- [继续入口四路径重放](C:/project/my-mate/tmp/re-review-ui-current/check-resume.mjs) 与 [结果](C:/project/my-mate/tmp/re-review-ui-current/result.log)：均确认越域 requestId；没有调用真实后端。
- [此前修复与验收记录](../../evidence/harness-runtime-convergence-20260915.md)：保留其 scope；既有 root check exit 0、48/48、15/15 等不能否定本轮新增的边界复现。

## 对照来源

1. [OpenAI 官方 Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)：本轮实际打开；从 `developers.openai.com/codex/multi-agent/` 重定向。依据：并行委派、结果汇总、线程控制、沙盒继承。
2. [OpenAI 官方 App Server](https://learn.chatgpt.com/docs/app-server)：本轮实际打开。依据：Thread/Turn/Item、初始化、resume/fork/steer/interrupt、终态通知。本文不声称 Codex 内部 loop 不公开；app-server 页面明确其实现开源，本轮没有完整审计该 Rust 实现。
3. [Hermes 官方架构](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)：本轮实际打开。依据：AIAgent 多入口共享、loop 分层、Provider resolver、SQLite session lineage、Memory/Context 单选插件。
4. [DeepSeek Harness 本地架构](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/architecture.md:44)、[Session 子系统](C:/Users/shaw3/Downloads/deepseek-harness-master/docs/subsystems/session.md:5)、[README](C:/Users/shaw3/Downloads/deepseek-harness-master/README.md:11)：本轮实际读取。该目录为无已核实 commit 的本地源码快照，不能代表当前远端 HEAD；相关文件 hash 记录在评审 snapshot 中。

结论支持“当前工作树仍有上述缺陷，需要继续收敛并验收”。三份定向 Astra 复核已完成；这不等于生产 parity、历史修复全部无效或完整 E2E 已通过。
