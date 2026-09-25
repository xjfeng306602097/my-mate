# Agent Loop / Worker 当前闭合复核

审查日期：2026-09-15。范围：当前工作区的 Direct 完成契约、Runtime Worker 会话分派、工具证据消费及 checkpoint 恢复。独立追踪当前源码；旧 `current-harness-review.md` 仅用于定位历史问题，不作为当前开放问题依据。没有修改产品源码、package、真实数据或 provider 配置。使用 ponytail skill 的最小验证原则；适用目录中未发现 AGENTS.md。

**结论：旧 S1/S2 已闭合；Worker 已具有持久化、保守恢复及共享完成判定，但完成上下文还没有跨入口完全统一。当前新确认 1 项 P2：新 Worker 会话缺失网页证据要求，会把没有检索证据的当前数值答案标记为完成。**

## 本轮证据

| 检查 | 本轮结果 | 范围与限制 |
|---|---|---|
| 当前 Worker conversation tests 隔离副本 | 25/25 | 保留当前全部测试逻辑；仅调整 import 路径，把会引入 app 的 helpers 替换为独立临时目录初始化。真实 Claude adapter 和真实 harness result builder 均执行。不是历史通过数，也不是完整 app/容器集成测试 |
| 新定向探针 | 3/3 | 一个断言确认残留缺陷，两个断言确认 source userRequest 和 DAG context 修复；不能把缺陷复现的 pass 算成产品验收成功 |
| 源码调用链检查 | 已完成 | app 路由分支 → Worker checkpoint → live/recovery completion；Direct capability projection → completion contract |
| 类型检查、真实 Provider、真实 Worker、UI、全仓测试 | 本轮未执行 | 他人提供的 45/45 Provider 和 CP check 不计入本报告的独立执行证据 |

证据：[当前测试副本](C:/project/my-mate/tmp/review-current/astra-loop-closure/current.test.ts)、[25/25 日志](C:/project/my-mate/tmp/review-current/astra-loop-closure/focused.log)、[定向探针](C:/project/my-mate/tmp/review-current/astra-loop-closure/probe.test.ts)、[3/3 日志](C:/project/my-mate/tmp/review-current/astra-loop-closure/probe.log)、[TS loader](C:/project/my-mate/tmp/review-current/astra-loop-closure/loader.mjs)。

测试均使用 `tmp/review-current/astra-loop-closure` 下独立 file-json 根目录和合成 provider 配置，无网络请求。Windows sandbox 的 `node --test` 子进程启动曾返回 `spawn EPERM`，随后以同一 Node 进程直接执行 node:test 文件通过；不是产品测试失败。预置 web_lookup 的恢复探针直接写入隔离 checkpoint fixture，以验证“已存在该字段”时的消费行为，**不代表 app 已有生成该字段的接线**。

复跑方式：先将 `MY_MATE_DATA_DIR` 指向该临时目录中的新 bootstrap 目录，设置 `MY_MATE_STORAGE_BACKEND=file-json` 和独立测试用 `MY_MATE_PROVIDER_SECRET_KEY`，再执行 `node --experimental-sqlite --loader ./tmp/review-current/astra-loop-closure/loader.mjs ./tmp/review-current/astra-loop-closure/current.test.ts`；将末尾文件换为 `probe.test.ts` 可复跑定向探针。

## 已复核闭合项

| 项目 | 当前源码与证据 | 判定 |
|---|---|---|
| 旧 S1：native result 缺失 name，live 使用摘要而 recovery 使用原 tool name | [live 配对](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:807) 先查已有 call，再将原 name 作为 fallback；[当前测试](C:/project/my-mate/services/control-plane/test/runtime-worker-conversation-turn.test.ts:308) 从真实 Claude adapter 生成无 name 的 web_fetch 错误结果 | 本轮 live/recovery/Direct 相等；失败 action ID 保留。旧问题关闭 |
| 旧 S2：Worker 嵌套结构化结果，导致授权错误码丢失 | [转换](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:206) 将结构化字段展开到 completion 所读的 content；[当前测试](C:/project/my-mate/services/control-plane/test/runtime-worker-conversation-turn.test.ts:374) 覆盖失败 write-first、新 ID write-retry 授权成功 | 三路径均 satisfied，成功 ID 为 write-retry，失败历史 write-first 仍保留。旧问题关闭 |
| 工具预算零值与非法输入 | [校验](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:287)、[零值保留](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:348)；当前测试第 2 项 | 入口 0 保留、负数拒绝；不据此推断所有 native SDK 零副作用支持 |
| 完整答案与 Windows 测试 fixture | 当前测试第 5 项调用真实 buildAgentHarnessResult，经 handoff 进入最终持久消息；[fixture](C:/project/my-mate/services/control-plane/test/runtime-worker-conversation-turn.test.ts:279) 使用合法 artifact run/node ID 并有失败清理 | 本轮原测试逻辑通过，旧 22/23 的 fixture 红灯不再开放 |
| 未配对工具、失败写操作和重放风险 | [未配对阻断](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:253)、[恢复副作用边界](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:404)；当前测试失败动作、未配对动作、完成 native effect、完成 side effect | 当前边界保守阻断；未删除历史失败来伪造成功 |
| ACK、重试、取消与持久完成恢复 | 当前 25 项覆盖 accepted reattach、未知 ACK 不 redispatch、只重试明确 pre-execution rejection、有限重试、迟到 ACK 不降级 terminal、取消迟到 accepted、onStarted 中断后恢复映射 | 模拟调度器与真实持久 store 的定向证据通过；尚未升级为真实跨进程 crash 证明 |
| 恢复使用原始 userRequest | [来源消息选择](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:433)、[恢复完成输入](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:556)；预置 web_lookup checkpoint 后以 Continue 恢复 | 原始“今日股价”仍触发缺证据 incomplete；新分派数仍为 1。消费接线关闭，字段生成仍见下方 P2 |
| durable DAG context | [上下文传递](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:248)；探针对比 DAG 子会话和无 context 的同一 workflow state 答案 | DAG 子会话 satisfied，无 context incomplete；本轮确认该输入已接通 |
| carried delegation failure helper | [Worker 共用 helper](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:243)、[Direct helper](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:2804) | 源码接线确认。未增加真实 native 委派重试的 end-to-end 用例，不宣称完整委派语义 parity |

## 当前高可信缺陷

### L1 / P2：新 Worker checkpoint 没有 route profile，跳过当前数值的网页证据门槛

**触发：** session 使用 `execution_boundary=runtime-worker`，用户请求会被 Direct capability projection 判为 web_lookup 的当前数值，例如 “What is the stock price of AAPL today?”。Worker 输出一个肯定数值答案，但没有任何成功网页工具证据。

**原因与精确位置：**

1. [app.ts:10100](C:/project/my-mate/services/control-plane/src/app.ts:10100) 直接进入 Worker dispatcher，没有经过 Direct 的 [capability projection](C:/project/my-mate/services/control-plane/src/app.ts:8975) 与 [route snapshot 写入](C:/project/my-mate/services/control-plane/src/app.ts:9003)。公共 [ConversationStreamTurnInput](C:/project/my-mate/services/control-plane/src/app.ts:3946) 也没有完成上下文参数。
2. Worker 在 [runtime-worker-conversation-turn.ts:443](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:443) 创建 checkpoint；[task-checkpoint-store.ts:583](C:/project/my-mate/services/control-plane/src/task-checkpoint-store.ts:583) 将新 checkpoint 的 route_profile 初始化为 null，Worker 随后不生成它。
3. live [runtime-worker-conversation-turn.ts:868](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:868) 和 recovery [同文件:557](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:557) 仅从该字段计算 requiresWebEvidence，结果为 false。[完成契约:2707](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:2707) 因而跳过网页证据条件。

**本轮实测：**同一请求和 “The AAPL stock price today is 250 USD.” 答案，工具结果为空。实际 projection=web_lookup；Direct contract=incomplete；Worker live=satisfied / checkpoint completed；模拟中断后的 durable handoff recovery=satisfied / checkpoint completed。恢复只用原 job，没有新派发。日志 `missing-web-route` 保存完整合成输入与输出。

**影响：**用户看到已完成，但当前数值并无执行证据；恢复会重复确认该完成状态。不是跨租户数据泄漏或副作用重放问题，因此定为 P2。它是事实判定差异，不仅是“少一个测试”。

**最小修复：**复用现有 capability projection，在公共 turn 入口生成并向 Worker 传递最小完成上下文，并在首个 Worker checkpoint 持久化；恢复继续消费同一 lineage 的原始 source request 与固定上下文。也可让 Worker 使用共享上下文计算函数，但不要复制 web_lookup 识别正则或单独发明第三套完成规则。缺省 route_profile 不应等价于明确“不要求网页证据”。补充新 Worker live/recovery 的同输入契约测试，及至少一个公共 app 分派入口接线测试。是否将 incomplete 自动续跑或转 review 是另一项现有产品语义，本缺陷不要求顺带改变。

## 架构判断与评分

统一标尺：4=主路径可运行；6=有持久化、恢复和定向故障证据；8=跨入口、协议、进程组合证据充分；10=长期生产数据及可复现横向基准。实现分评估机制和已确认缺陷；验证分只评证据强度。误差约 ±0.5，不是成功率。

| 范围 | 实现 /10 | 验证 /10 | 依据 |
|---|---:|---:|---|
| Agent Loop / Provider 总体 | 7.5 | 6.8 | 三条路径已经共享核心完成判定；旧 S1/S2 闭合。仍有完成上下文生成差异，跨 native Provider 实测不足 |
| Worker 会话执行边界 | 7.3 | 6.8 | paired evidence、结构化结果、完整 handoff、checkpoint、保守 ACK/副作用恢复齐备；L1 影响最终状态正确性 |
| Worker 恢复与一致性 | 7.1 | 6.5 | durable completed recovery、reattach、fencing 外壳、有限 pre-execution 重试均有实现；本轮是文件 store 与模拟 transport，未验证真实 CP/Worker 双进程 kill 点 |

My Mate 已具备 Harness 的实质层次：会话外壳、Provider 协议、工具证据、状态和完成契约、checkpoint、执行边界和 DAG 子会话上下文，而非单纯重复请求 LLM 的 while-loop。Direct、Worker 的共享函数已经减少分叉，下一步应统一“模型与工具产出的事实 + 持久完成上下文”，无需机械合并所有循环。

可用于主报告对照的结论：Codex 式可观察执行生命周期、Hermes 式多入口共享核心、DeepSeek Harness 式持久日志重建不变量，都是检视这里的有效标准；本轮未重新调研其远端最新文档或同条件 benchmark，因此不给竞品打数值分，也不宣称可靠性达到同等水平。DAG 的依赖 binding、预算与多 Agent 树级限制由独立分域审查负责，本报告不借子会话 context 探针推断整体 DAG 正确性。

## 当前仍缺少的验证

- 公共 app → native Worker → provider adapter → durable facts → 恢复 UI 的端到端一致性，尤其网页证据、错误授权及未解决委派失败。
- 真实 CP/Worker 双进程重启，在工具副作用完成但回执未确认时仅执行一次；目前测试证明保守策略，不证明所有外部工具 exactly-once。
- 最新安装包、真实容器、真实 Provider 和长任务压力矩阵。本轮未访问密钥、未使用真实 provider，也没有把历史运行数累计成当前证据。

审查完成时关键文件 SHA-256：

| 文件 | SHA-256 |
|---|---|
| runtime-worker-conversation-turn.ts | 4CDC0ED3A7E160D388BCF2DB2292014B5278EDCD488B54169DBAF463179C49D6 |
| conversation-provider.ts | 745839974218A7B9A15C445D92E03BD6C5EDEB8E1DDF322B62255CE7ECE78AC2 |
| app.ts | D5FD3A4CB8086BEA37259723DAC8DDEAD9FD2A40A6F488B77A7B40B6E4B587DB |
| task-checkpoint-store.ts | 7B1B58B245FA5496C3520904BFAAC9817FF51A8038053523E75ED8344D6E0CE2 |
| runtime-worker-conversation-turn.test.ts | 79BCCC024B50DE98CB97BFD86D15FCF9CE0F2044AFAF504F4BCDF2FDCA7343D0 |

工作区另有并行变更，以上仅绑定本报告所读快照；provider 的 allowed-tools 段未被本审查修改。
