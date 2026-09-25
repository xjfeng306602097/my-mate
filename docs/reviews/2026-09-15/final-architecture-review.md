# My Mate 架构复审（2026-09-15，当前工作树）

> 时间边界：本文件为本日较早的修复前评审，保留作历史记录。后续修复后的重新核验、评分和新发现见 [当前架构复评](./current-architecture-reassessment.md)。不要把下述 P1 清单全部当作当前未修复项。

## 结论

My Mate 已经超过 Agent + 工具调用原型：它有持久 Session/Run/Task、结构化 DAG、并行子 Agent、Human Gate、Provider 能力探测、Skill/Plugin 注册、租约 fencing、进程恢复和较完整的审计投影。

当前实现的架构广度可以和 Codex、Hermes、DeepSeek Harness 放在同一类 Agent Harness 讨论中，但生产可靠性还没有达到可以宣称“同等级”的程度。主要原因是少数跨边界契约仍未闭合，而不是缺少更多模块。当前综合成熟度评为 **6.8/10**。

评分口径：0=没有实现，4=主路径可用，6=有结构并有定向恢复测试，8=跨路径/跨进程证据充分，10=有长期生产基准和故障数据。

| 领域 | 评分 | 判断 |
| --- | ---: | --- |
| Agent loop / Provider | 7.0 | Direct loop 的工具门禁、完成契约、检查点已有较强结构；Worker loop 的 checkpoint/retry 契约仍不一致 |
| Multiple Agent | 7.0 | 子 Session、binding snapshot、并发、取消和租约基础完整；跨 Agent Memory 与后台 workspace 隔离存在 P1 |
| DAG / Workflow | 7.0 | 编译、typed dependency、版本 pin、rework、恢复和 lease fencing 较强；关系型结果写回和空图终态有缺口 |
| Memory | 6.0 | 治理字段、候选审核、敏感度、保留期、混合检索齐全；跨 Agent 可见性和 capture-to-recall 实效不足 |
| Skill / Plugin | 7.5 | manifest、digest、入口边界、scope 继承、symlink 防逃逸和注册回滚均有实现与测试 |
| 恢复 / 观测 / 生产证据 | 6.0 | 服务端重启、竞态和协议测试较好；尚缺统一事件真相、跨边界恢复及真实桌面/外部 Provider 长跑证据 |
| **总体** | **6.8** | 成熟控制面雏形，尚未达到生产级 Harness 的证据门槛 |

## 已经落地并有证据的部分

前一轮七项修复在当前工作树已完成：

1. Provider `tool_continuation=false` 时，普通 Direct 不再暴露副作用工具或错误执行第二轮。
2. AgentRun 只有在 completion contract 评估后才写入终态。
3. Reviewer 自动 rework 会清理失效的 dependency result binding。
4. file-json lease 使用 SQLite sidecar 做权威协调；损坏记录 fail-closed，fencing token 单调递增。
5. 父 DAG 取消会 abort 活动子 controller，并支持跨进程持久取消请求。
6. Worker timeout/abort 会取消后台 job，迟到 ACK 会重发取消，迟到 cleanup 不会覆盖已释放租约。
7. Skill script 使用继承的 Agent scope，临时 workspace、deny glob、只读边界及 symlink/junction 逃逸都有回归覆盖。

当前证据包括：Agent loop 33/33、Provider 45/45、Checkpoint 19/19、DAG 生命周期 106/106、lease fencing 13/13、三种存储模式进程重启 4/4、Worker/Skill 49/49、真实 Worker WebSocket Human Gate 2/2、根 `npm run check` 通过。证据主要是隔离测试、真实子进程和 Worker 协议链路；不等于桌面 UI 或真实外部模型的生产 E2E。

## 必须优先处理的问题

### P1-1：runtime-worker DAG 的能力契约互相冲突

`services/control-plane/src/runtime-worker-conversation-turn.ts:122` 将 Worker dispatcher 的 `checkpoint` 声明为 `false`，而 `services/control-plane/src/agent-dag-runner.ts:2181` 在 `runtime-worker` 边界启动 DAG 时无条件要求 checkpoint 能力。生产配置选择该边界时，DAG 会在启动前抛出 `agent_dag_turn_capability_missing`。这会让整个 runtime-worker DAG 路径不可用。

最小修复是二选一：实现 Worker 的 durable checkpoint/恢复协议并补 app 构造到 DAG 启动的集成测试；或在配置加载阶段明确拒绝该边界，避免运行时才失败。不能继续让 capability 宣称和 runner 前置条件相反。

### P1-2：Agent-scoped Memory 在同一 workspace 内可被其他 Agent 检索

`services/control-plane/src/memory-retrieval-index.ts:260` 的可见性过滤限制了 workspace、user 和 sensitivity，但没有要求 `scope_kind === "agent"` 的 `scope_id` 等于当前 Agent。子 Agent 在不传 `scopeKind/scopeId` 时可能拿到同 workspace 其他 Agent 的记忆，形成租户内越权读取。

修复时应把当前 Agent identity 作为检索上下文的必填字段，默认只允许匹配的 agent scope；没有可信 Agent identity 时应拒绝 agent-scoped 结果。需要两个 Agent、同 workspace、交叉查询的回归测试。

### P1-3：后台子 Session 可能落到 `default` workspace

`services/control-plane/src/agent-dag-runner.ts:3587` 创建子 Session 时没有传 workspace。`services/control-plane/src/session-store.ts:163` 退回 ambient `getActiveWorkspaceId()`，无请求上下文的 recovery/cron runner 会再退回 `default`。结果是 DAG 属于 workspace A，而子 Session 被写入 default，破坏列表、授权、Memory 和取消查找。

修复应让 `createSession` 接受显式 `workspaceId`，并让 DAG runner 始终传 `dag.workspace_id`。需要无请求上下文的跨 workspace recovery 测试。

### P1-4：关系型 workflow primary 下 Reviewer 结果验证不会持久化

`services/control-plane/src/agent-orchestration-store.ts:828` 的 `verifyAgentTaskResult` 只写 JSON 文件；当 relational primary 生效时，`listAgentResults` 读的是关系表。`services/control-plane/src/relational/workflow/primary-store.ts:360` 的写入路径还是 insert-only，因此审核状态和 evidence 在下一次读取或重启后会回退到旧值。

修复应增加 relational result update/upsert，并让 verification 使用同一权威事务写入；随后补 relational primary 的 fresh-read/restart 回归。否则 Reviewer accepted/rejected、rework 和 DAG completion 在不同存储后端会得到不同结果。

## P2 问题与设计债务

| 优先级 | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| P2 | Kimi ACP 只识别 `completed/failed/error`，忽略 `success/succeeded/done/cancelled` 等终态别名 | `services/runtime-worker/src/provider-adapters/kimi.ts:100` | 工具结果丢失，loop 可能等待到超时 |
| P2 | Worker envelope 固定 `retry_policy.max_attempts=1` | `services/control-plane/src/runtime-worker-conversation-turn.ts:107` | 瞬时 transport/lease/provider 故障直接失败，无法利用恢复策略 |
| P2 | 空 DAG 的 `allTerminal` 要求 `nodes.length > 0` | `services/control-plane/src/agent-dag-runner.ts:2661,2738` | 零节点执行后可能保持 `running`，没有 terminal event，supervisor 重复调度 |
| P2 | `subagent-provider.capabilities()` 使用 `listAgentDags(workspace)[0]` 推导 delegation depth | `services/control-plane/src/subagent-provider.ts:421` | 多 DAG workspace 返回无关 policy，客户端可能错误规划委派 |
| P2 | compaction snapshot 写入 session metadata，但 checkpoint resume 未证明把 snapshot/version 恢复到 provider history | `services/control-plane/src/conversation-provider.ts:2290`、`task-checkpoint-store.ts:54` | kill/restart 后可能丢失用户约束或重复工具动作 |
| P2 | total token budget 预检主要看 input，最终 output 计费未统一进入 completion contract | `services/control-plane/src/conversation-provider.ts:3934` | 输出超预算仍可能返回 satisfied |

## 与参照 Harness 的比较

比较只采用已读取的公开文档或源码行为，不推断未公开的内部实现，也不把模块数量当作成熟度。

| 维度 | Codex | Hermes | DeepSeek Harness | My Mate 当前判断 |
| --- | --- | --- | --- | --- |
| 主 loop | 产品公开行为强调受权限约束的任务执行；内部 loop 细节不公开 | 对话、工具、后台任务和 provider 生命周期整合 | 可插拔 loop，turn/step/tool 事件可回放 | Direct loop 已较完整，但 Direct/Worker checkpoint 与 retry 尚未统一 |
| 多 Agent | 公开层面强调有界委派和权限控制；内部实现不作推断 | Subagent、Kanban/后台任务和 provider 扩展 | Subagent 是 capability seam，不把所有治理塞进插件 | DAG/子 Session/角色 binding 是 My Mate 的强项，workspace 与 Memory 隔离仍需补强 |
| DAG / workflow | 公开资料不足以证明同等 DAG 语义 | 更偏任务/会话管理，非严格 DAG source of truth | 核心重点是 Session truth，不是 DAG | My Mate 的结构化 DAG、join、rework、lease fencing 更丰富，但 relational parity 未闭合 |
| Memory | 公开内部细节有限 | provider lifecycle、稳定 prompt snapshot、后台串行同步较成熟 | append-only SessionEvent、事务化 compaction/replay 最强 | My Mate 的治理 schema 最丰富，但实际 capture/recall funnel 和 agent isolation 需要证明 |
| Skills / Plugins | 权限和技能是产品级入口 | Skills 与 Memory provider 生态成熟 | typed capability seam、fail-loud 更清晰 | manifest/digest/scope 已有基础，但要统一 capability matrix |
| 可靠性证据 | 本轮不声称有可比生产 benchmark | 公共项目行为可参考，内部线上数据未知 | 事件回放/compaction 语义清晰 | 已有大量定向和重启证据，缺跨边界、跨租户、桌面真实长跑验收 |

判断：My Mate 在 DAG 治理、结果 provenance、权限模型和一方 Memory 治理上有自己的优势；在 DeepSeek Harness 的事件真相/compaction 可重放、Hermes 的 provider lifecycle 和 Worker/Direct 统一性方面仍落后。它已经可以称为“有成熟控制面设计的 Agent Harness”，还不能称为“达到三者生产可靠性同等级”。

## 推荐落地顺序

1. **先修 P1-1 到 P1-4**：这些问题会导致整条执行路径不可用或跨 Agent/跨 workspace 数据越权。
2. **补 P2 的终态与协议归一化**：Kimi 状态别名、空 DAG terminal、Worker retry、subagent capability policy。
3. **统一 Direct 与 Worker 的 checkpoint/retry/compaction 合同**：实现同一套 durable turn event 与恢复语义，避免按 execution boundary 改变正确性。
4. **修 Memory funnel**：为每次 eligible → extract → candidate → review → commit → recall → use 记录可解释事件；先处理 agent isolation，再优化 embedding 和召回率。
5. **建立生产验收门禁**：每个 P1 至少需要控制面定向测试、真实多进程/重启测试、跨 workspace/Agent 隔离测试，以及桌面实际操作或明确记录尚未覆盖的边界。真实 Provider 和桌面 E2E 未完成前，不发布“生产级 parity”结论。

## 独立审计原始记录

- [Astra Agent loop](../../../tmp/architecture-review-20260915/astra-loop.md)
- [Astra Multiple Agent](../../../tmp/architecture-review-20260915/astra-multi.md)
- [Astra DAG](../../../tmp/architecture-review-20260915/astra-dag.md)
- [Hermes gap analysis](../../14-hermes-desktop-gap-analysis-and-next-iteration-plan.md)
- [Memory comparison](../../120-memory-architecture-comparison-hermes-qm-deepseek-2026-08-14.md)
