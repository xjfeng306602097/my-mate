# My Mate 架构复审（2026-09-15，历史初稿）

> 最新入口：[当前 Harness 评审与后续落地清单](./current-harness-review.md)，2026-09-16 完成。三位 GPT-6 Astra 复核 Terra 收束后的工作树：实现 7.3/10、验证 6.6/10；当前确证 1 项 P1、4 项 P2，另有终态事件 fencing 待交错验证。已关闭问题和最终安装包验收边界以最新报告为准。下文及其他阶段报告保留为历史记录。

> 历史阶段记录：本文件早期列出的部分 P1/P2 已有后续修复，[阶段评审](./final-architecture-review.md) 记录了当时的复核。具体哪些旧项已过时，以最新报告及 [DAG 独立复核](./astra-dag-validation.md) 的逐项说明为准。

## 结论

My Mate 已经超过“能跑通 Agent + 工具调用”的原型水平，具备持久 Session、结构化 DAG、并行 Agent、Human Gate、Provider 能力探测、Skill/Plugin 隔离、租约与进程恢复等完整控制面。但当前还不能按 Codex、Hermes 或 DeepSeek Harness 同等的生产可靠性宣称：主要差距集中在**跨路径终态一致性、取消语义、能力门禁、上下文恢复和多进程边界**，而不是缺少更多模块。

本报告基于当前 dirty worktree 的源码追踪、隔离 mock 定向验证、已有 E2E 证据和三份独立 GPT-6 Astra 复审。没有修改生产代码、没有启动用户正式服务、没有调用真实 Provider。

## 评分口径

0 表示没有可用实现，2 表示原型，4 表示主路径可用，6 表示有结构并有定向恢复测试，8 表示跨路径、跨进程证据充分，10 表示有独立生产基准和长期运行证据。分数衡量当前实现和证据，不衡量代码量。

| 领域 | 分数 | 判断 |
|---|---:|---|
| Agent loop / Provider | **6.0/10** | 双流式路径和工具循环较完整，但工具能力门禁、completion contract、token 预算仍有冲突 |
| Multiple Agent | **7.0/10** | 子 Session、绑定、租约、并发和生命周期结构完整；取消与树级预算尚未闭合 |
| DAG / Workflow | **6.5/10** | 编译、typed dependency、32 KiB 预算、恢复和关系事务较强；自动 rework pin 与 file-json lease 存在高风险缺口 |
| Memory | **5.5/10** | 治理模型丰富，但历史运行数据表明 capture/commit/recall 的实际激活很弱；需要先证明可用性 |
| Skill / Plugin | **7.0/10** | manifest、digest、注册回滚和沙盒路径已存在；Skill 脚本未继承 Agent glob scope |
| 生产证据 | **5.5/10** | 服务端重启和关系存储证据较好；桌面完整 E2E、竞态和长时间运行证据不足 |
| **总体** | **6.2/10** | 有成熟控制面雏形，距离生产级 Agent Harness 还需收敛关键边界 |

## 与竞品的正确对比

| 参照 | 已核实的强项 | My Mate 应借鉴 | 不应照搬 |
|---|---|---|---|
| Codex | 本轮官方页面返回 403，不能把未经读取的页面当作证据；历史本地决策文档只可作为弱参考 | 简单的主 Agent + 有界委派心智，减少用户面对内部 DAG 对象 | 不能仅凭产品表面或模块数量声称“达到 Codex” |
| Hermes Agent | Conversation-first、Skills、Subagent、Memory provider 生命周期，后台任务有界等待和关闭 | Provider lifecycle、稳定 prompt snapshot、后台队列、可见失败和 abandoned work | 隐式委派不能替代需要审阅、交付和恢复的 Workflow |
| DeepSeek Harness | 本地源码 `C:\Users\shaw3\Downloads\deepseek-harness-master` 的 SessionEvent、可插拔 agent loop、typed capability seam、turn/step/tool durable event | 把事件日志作为 Session truth；模型上下文和 UI 都从事件投影；能力不满足时 fail loud | 不把所有治理、权限和审计都变成无特权插件 |

Hermes 与 DeepSeek 的公开源码已读取并记录在 [agent-loop.md](./agent-loop.md)、[multi-agent-extensibility.md](./multi-agent-extensibility.md) 和历史 Memory 对比文档中。Codex 官方域名在本轮网络请求返回 403，因此 Codex 对比只保留抽象层级判断，不编造其内部实现或性能结论。

目标架构仍应是：

```mermaid
flowchart LR
  Conversation --> Direct
  Conversation --> WorkflowRun
  Direct --> AgentLoop
  WorkflowRun --> AgentDagRunner
  AgentLoop --> Capability[Provider / Tools / Skills / Plugins]
  AgentDagRunner --> SessionTruth[Durable events + projections]
  AgentDagRunner --> Recovery[Lease / checkpoint / gate / retry]
```

## 必须优先修复的问题

### P1：普通 Direct 仍可能调用“不支持 continuation”的副作用工具

Provider probe 会记录 `tool_continuation=false`，但 `conversationRequestContext` 只对 required tool 做门禁，普通 Direct 仍可执行工具并发起第二轮请求。Astra mock 在流式和非流式路径均复现了“一次工具执行、两次请求、最终 satisfied”。

证据：[agent-loop.md](./agent-loop.md)，源码 [provider-probe.ts](C:/project/my-mate/services/control-plane/src/diagnostics/provider-probe.ts:448)、[conversation-provider.ts](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:1431)。

修复验收：当 capability 明确声明 continuation 不可用时，副作用工具必须被拒绝或只允许显式 observation-only 工具；断言没有 executor 调用、没有第二轮请求，并在 UI 中显示可解释原因。

### P1：AgentRun 先完成，之后才发现 completion contract 不完整

流式和非流式 loop 在计算 completion contract 前先写入 `agentRun.status="completed"`。`finish_reason=length`、预算耗尽、未解决工具失败或中断时，会出现 durable run completed、最终回复 incomplete/blocked 的矛盾，恢复和面板可能跳过待处理工作。

证据：[agent-loop.md](./agent-loop.md)，源码 [conversation-provider.ts](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4189)、[conversation-provider.ts](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:4813)。

修复验收：先评估 contract，再原子写入 run/reply/checkpoint；length、budget、tool failure、interrupt 均必须有一致的终态和可恢复状态。

### P1：自动 reviewer rework 保留旧 dependency pin

自动 rework 会重新排队祖先节点，却没有清除下游 `dependency_result_bindings`；绑定函数发现旧 pin 后跳过，因此汇总节点可能继续消费 v1。人工 retry 路径已有失效逻辑，说明两条路径语义不一致。

证据：[dag.md](./dag.md)，源码 [agent-dag-runner.ts](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3303)、[agent-dag-runner.ts](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1464)。

修复验收：A→B(all-join)→reviewer reject 后 A 产生 v2，B 必须持久化并消费 v2；旧结果仍可审计但不得作为新一轮输入。

### P1：文件租约的过期检查、删除、抢占不是原子操作

file-json backend 先读过期租约，再删除，再 `openSync("wx")` 抢占。两个进程可以同时观察到过期并围绕删除和 fencing token 竞争。SQLite primary 已有较强事务路径，但 file-json 仍是受支持的后端。

证据：[dag.md](./dag.md)，源码 [agent-dag-lease-store.ts](C:/project/my-mate/services/control-plane/src/agent-dag-lease-store.ts:150)。

修复验收：两进程竞争同一 DAG 的 lease race 测试必须保证只有一个 owner；生产多进程模式应默认 SQLite，或 file-json 必须提供原子 claim/fence primitive。

### P1：父取消可能只改变子状态，未中断正在执行的子 controller

父 DAG `cancel()` 只 abort 自身 controller；store 递归把 child 标记 cancelled，但同进程已运行的 child controller 未被触发。Provider/tool 可能在持久状态已 cancelled 后继续写入。

证据：[multi-agent-extensibility.md](./multi-agent-extensibility.md)，源码 [agent-dag-runner.ts](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2204)、[agent-orchestration-store.ts](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:985)。

修复验收：阻塞 child provider，取消 parent，必须在一个有界时间内 abort child controller；取消后不得再执行 tool/action，终态事件可幂等重放。

## P2 与设计债务

1. **Worker timeout 只 finish，不 cancelJob。** 超时后 worker 可能继续消耗 Provider、工具和 artifact 资源。见 [multi-agent-extensibility.md](./multi-agent-extensibility.md)，[runtime-worker-conversation-turn.ts](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:149)。
2. **Skill script 未继承 Agent 的 read/write globs。** Docker 绑定整个 workspace root，子 Agent 的声明式权限可能被绕开。见 [skill-script-runner.ts](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:42)。
3. **总 token budget 只在请求前估算 input，未在最终 contract 中计入 output。** 可能超预算仍返回 satisfied。见 [conversation-provider.ts](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:3934)。
4. **上下文压缩摘要没有明确进入跨进程 checkpoint 恢复的 provider history。** 需要 kill/restart after compaction 的实测验收。见 [agent-loop.md](./agent-loop.md)。
5. **DAG 达到最后一个 agent-run 配额后可能先进入 waiting_human，再判断所有节点已完成。** 需要 exact-boundary 回归。
6. **terminal event replay 缺少当前 lease fence。** 老 owner 可能从旧快照追加终态事件。
7. **父子 DAG 各自计算预算，未证明树级 aggregate budget。** 嵌套委派可能把 runs、tool rounds、runtime 按树放大。
8. **Memory 架构丰富但实际 capture-to-recall 信号弱。** 历史运行记录为 0 background commits、低 recall hit ratio、0 embedding hits；下一阶段先做可解释 funnel 和固定 corpus 验收，不要继续扩展 schema。

## 已经做得好的部分

- AgentDag compile 校验依赖、角色、工具和 Provider binding；typed dependency result、result version 和 32 KiB bundle 已落地。
- SQLite relational primary 的重启、租约、历史修复、事务故障注入有服务端证据；不能把它扩大成完整桌面生产 E2E。
- Child session 有 parent/run/DAG/task 链接和 binding snapshot；Plugin manifest、digest、入口根目录、部分注册失败回滚存在。
- Memory 的 candidate、provenance、sensitivity、retention、review-first 治理模型比 Hermes 内置小文件更完整；问题是激活与结果可见性。
- Studio 之前的 DAG UI 缺陷已有修复证据，但 2026-09-12 的桌面复验章节仍未完成，不能把 API/CLI 通过写成完整 UI E2E。

## 建议落地顺序

### 1. 先闭合“终态与取消”

统一 completion contract → AgentRun/DAG/Session 的原子状态转换；父取消传播到 child controller；Worker timeout 调用 cancelJob；补 terminal replay fence。优先级高于新增 Agent 能力。

### 2. 再闭合“能力与权限”

Provider capability gate 必须覆盖普通 Direct；Skill script 必须复用 workspace scope；将 tool continuation、side effect、required tool 变成显式 capability matrix。

### 3. 修复 DAG 版本与并发边界

自动 reviewer rework 复用 manual retry 的 pin invalidation；file-json 禁止作为生产多进程默认，或完成原子 lease；定义 parent-tree aggregate budget；补 exact-boundary 测试。

### 4. 恢复语义与 Memory 证明

checkpoint 绑定 compaction snapshot/version；kill/restart after compaction 验证 provider history；建立 Memory funnel（eligible → extract → candidate → review → commit → recall → use），先让结果在 UI 可解释。

### 5. 生产验收门禁

每项修复至少需要：Control Plane 定向测试、真实子进程/重启测试、桌面应用实际操作测试、故障注入或竞态证据。当前不能用静态审查代替这些门禁，也不能用服务端 E2E 代替完整桌面 E2E。

## 独立报告

- [Agent loop / Provider / recovery](./agent-loop.md)
- [DAG / Workflow](./dag.md)
- [Multiple Agent / Skill / Plugin](./multi-agent-extensibility.md)
- [Memory architecture comparison](../../120-memory-architecture-comparison-hermes-qm-deepseek-2026-08-14.md)

## 审查边界

本轮没有声称通过未完成的长时间测试。三份 Astra 报告中，若测试进程在审查窗口内没有返回，则仅作为静态或 mock 证据；所有生产级结论都应在按上述顺序修复后重新做服务端、多进程和桌面应用 E2E。
