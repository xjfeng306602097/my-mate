# My Mate 当前实现：九维与六维 Harness 复评

日期：2026-09-24  
用途：交由 Claude / Opus 独立复核的评审结果，不是实施完成证明。  
量表基线：`Claude outputs/143-claude-independent-review-2026-09-23.md`。  
计划基线：`Claude outputs/144-core-six-dimension-optimization-plan-2026-09-23.md`。  
被审对象：`C:/project/my-mate` 当前工作区，HEAD `363a6c6c594deb71c8d04a3ef3e9a838d76560fa`，分支 `codex/long-task-release-candidate-20260812`。

## 1. 结论

**本次 My Mate 九维评分 74.1 / 100，六维核心评分 72.6 / 100。** 相比 Opus doc 143 的 71.8 / 69.4，按未舍入值分别提高 2.32 / 3.27 分。有实现层面的改善，但尚未达到 doc 144 预估的约 85 分，也没有证据支持“核心 Harness 已追平 Codex”。

My Mate 的优势仍是持久 DAG、类型化依赖结果、工作区交付和桌面产品整合；弱项仍是不同入口执行语义的一致性、隔离边界、长上下文回读的可靠性，以及真实模型质量和发布证据。**九维覆盖面较强，不等于六维执行内核同样成熟。**

本次 149 个定向测试通过，Control Plane 类型检查通过；另加的四个对抗探针均复现缺陷。两者并不矛盾：已有测试覆盖了主要契约，对竞态、序列化膨胀和参数边界覆盖不足。

这些是人工工程成熟度评分，不是任务成功率或安全认证。建议按约 ±3–5 分的判断误差理解总分，这不是统计置信区间。接近的分数不能用于严格排位；路径写入越界等问题也不能被其他维度的高分抵消。

## 2. 比较口径与证据限制

### 2.1 本次实际做了什么

- 阅读当前 Loop、HTTP/Stream 入口、checkpoint、路径守卫、容器生命周期、网络契约、上下文分页、DAG runner、插件/MCP 和质量评测实现。
- 执行 130 个 Loop / Workspace / Context / DAG Result / Skill / Eval 定向测试；另执行 10 个插件测试、9 个 DAG 继承和取消测试，总计 149 个，无失败或跳过。
- 在 Windows 临时夹具中实际创建 junction，确定性安排目录替换，验证路径竞态；通过生产函数验证分页错误；用 mock Docker CLI 验证 argv 保真。
- 重新抓取 Codex 官方协议与沙箱文档、Hermes / DeepSeek Harness / pi 固定版本的部分源码，核对可借鉴的设计。

### 2.2 没有声称完成的验收

- 未对四家执行同模型、同预算、同任务集的盲测。
- 未对当前工作区执行真实 Provider、Docker 容器攻击、多进程崩溃恢复、安装包或 Electron UI E2E。DAG 测试中的“其他 owner 取消”是持久状态/heartbeat 夹具，不是本轮实际启动两个生产进程。
- D8 桌面维度沿用已有能力分，没有通过新的 UI 实测重新背书。D5 没有新增大规模真实 embedding 基准。
- 本次评的是含未提交改动的工作区。开始时 `git status --short` 有 760 条记录，不能把该工作区结果直接归给 HEAD 对应的发布包。
- **竞品数字完整沿用 doc 143 的固定基线**；本轮只对部分材料作源码/文档复核，没有冒充重新跑完竞品九维验收。

证据标记：R＝本轮运行验证；S＝本轮源码核查；D＝官方文档；H＝继承旧评审/未重跑。源码存在、函数调用接通、真实环境正确运行是不同层级。

## 3. 九维评分

每维 0–5，九维总分＝Σ（维度权重 × 维度分 / 5）。权重与 doc 143 相同。

| 维度 | 权重 | My Mate 旧分 | 当前分 | Codex 基线 | Hermes 基线 | DeepSeek Harness 基线 |
|---|---:|---:|---:|---:|---:|---:|
| D1 Loop、取消、生命周期 | 20 | 3.4 | **3.8** | 4.3 | 4.0 | 4.2 |
| D2 Multiple Agent | 12 | 4.2 | **4.2** | 4.2 | 3.9 | 4.0 |
| D3 持久 DAG / Workflow | 15 | 4.4 | **4.4** | 1.5ᴺ | 3.4 | 2.6 |
| D4 Context、压缩、输出治理 | 12 | 3.4 | **3.5** | 4.0 | 4.2 | 3.9 |
| D5 Memory | 10 | 3.0 | **3.0** | 3.0 | 3.6 | 1.5ᴺ |
| D6 Skill / Plugin / MCP | 10 | 4.1 | **4.1** | 4.5 | 3.9 | 4.0 |
| D7 隔离、网络、权限 | 12 | 2.8 | **3.0** | 4.2 | 3.0 | 3.0 |
| D8 Artifact / 桌面交付 | 4 | 4.2 | **4.2** | 2.5ᴺ | 3.0 | 3.0 |
| D9 评测、可观测、发布证据 | 5 | 2.5 | **2.5** | 3.8 | 3.4 | 3.6 |
| **九维 / 100** | **100** | **71.8** | **74.1** | **72.3** | **73.6** | **67.8** |

ᴺ：该维度不是所审开源仓库的主要目标，或产品实现不在该仓库内。例如不能从 Codex 开源仓库中的桌面交付分，推断其完整商业桌面产品体验差。DeepSeek Harness 的外置 Memory 也不等于没有接入能力。

### 各维变化的理由

| 维度 | 本轮依据 | 保留或调整原因 |
|---|---|---|
| D1 | R/S | HTTP messages 开始复用回合主体、命令接入共享容器 lifecycle、存在闭集 outcome 和回归测试，给予 +0.4；Worker 分发外层与首消息入口仍分叉，checkpoint 映射未完全接入，不能给 4 分以上。 |
| D2 | R/S/H | 本轮补核权限/深度/预算继承、委派关系、父子取消和重试计账。纠正“取消级联未实现”的泛化说法；未覆盖所有 Conversation → 子 Agent 中断入口，保持 4.2。 |
| D3 | R/S/H | result protocol、文件证据、版本绑定相关测试提供支持，持久编排仍是长项。没有新增真实崩溃/多进程 E2E，不增加已有的 4.4；Planner 语义质量不足主要计入 D9。 |
| D4 | R/S | digest 授权回读、较大分页、canonical user_messages 有改善，给予 +0.1。分页稳定性和编码膨胀已复现失败；来源过滤、预算和裁剪存档仍有缺口。 |
| D5 | S/H | 有检索、索引、版本/隐私机制及质量 evaluator；小语料与 mock embedding 不能代表真实召回质量，本轮不加分。 |
| D6 | R/S/H | 插件权限/执行策略声明、包激活回滚和 Skill 测试支持原分。MCP 已使用 SDK 默认最小环境加显式配置，不能误说成完整继承 process.env；仍缺端到端取消和隔离实测，保持原分。 |
| D7 | R/S | 共享路径守卫、静态链接拒绝、Command 最小环境/非 shell 启动等值得 +0.2。路径竞态、Service 旁路和 public 不限流仍阻止更高评分。 |
| D8 | H + 局部 R | 交付文件协议测试可用，但本轮没有打开桌面应用验收。4.2 是继承值，不是新 UIUX 评级。 |
| D9 | R/S/H | deterministic evaluator 能发现协议错误，但语义与产物验收有漏洞；无绑定当前脏工作区的真实轨迹、CI/安装包验收证据，保持 2.5。 |

## 4. 六维核心评分

只取 D1、D2、D4、D6、D7、D9，权重合计 71：六维分＝Σ（六维权重 × 维度分 / 5）× 100 / 71。D3、D5、D8 不参与。

| 框架 | 九维 | 六维核心 | 解释 |
|---|---:|---:|---|
| My Mate：Opus 原评 | 71.8 | 69.4 | doc 143 固定基线 |
| **My Mate：当前工作区** | **74.1** | **72.6** | 执行内核有改善，关键边界仍未闭环 |
| Codex | 72.3 | 84.2 | 核心协议、隔离和工具生命周期基线更强 |
| Hermes | 73.6 | 75.8 | 上下文管理与长期助手能力有参考价值 |
| DeepSeek Harness | 67.8 | 76.8 | 核心工具/工作流契约值得借鉴，产品覆盖面不同 |

My Mate 当前六维未舍入值约 72.6479，Codex 基线约 84.1690，相差约 11.5 分。Hermes/DSH 与 My Mate 相差约 3–4 分，处于人工评分误差量级，不能说已证明任务成功率存在同等差距。九维数值略高于 Codex/Hermes，也不构成整体领先证据。

机器计算见 `output/harness-rescore-20260924/scorecard.json`。各总分直接从未舍入中间值保留一位，避免二次四舍五入。过程更新中的约 74.2 / 72.8 已由该精确计算结果替代。

## 5. 当前仍需处理的主要问题

### F1 · 高优先级：路径守卫仍可被父目录替换绕过（R）

位置：`services/control-plane/src/workspace-path-guard.ts:102`，`writeFileGuarded`。

流程是检查路径 → mkdir → 记录父目录身份 → 创建临时文件 → 再查身份 → rename。若在 mkdir 返回后、首次记录身份前将父目录替换为 junction，两次身份比较都会看到被替换后的目录。

本轮在 Windows 上用临时目录夹具、`fs.mkdirSync` hook 精确安排该时间窗口，实际创建 junction，观察到：`rejected=false`，`outside_fixture_written=true`。写入目标仅为测试临时根目录下的另一个 sibling 目录，测试后已清理；没有访问用户文件。

这证明的是生产写入函数在“另一执行主体能替换可写父目录”的威胁模型下存在 TOCTOU。不是声称已从真实 Docker 容器突破宿主隔离。静态 symlink/hardlink 测试通过，也不能证明竞态安全。

验收要求：使用能保证目录/文件句柄身份与根约束的机制，或先从权限模型上禁止不受信主体并发修改该树；覆盖 Windows junction、父目录 rename/swap、read/write/delete/rename 各入口。不能只再加一次路径字符串检查。

### F2 · 高优先级：入口只共享到内层，执行边界与终态尚未统一（S）

- `app.ts:21295` 的 HTTP messages 路由直接调用 `runSessionConversationTurn`。
- `app.ts:9942` 的 `streamSessionConversationTurn` 外层才包含受保护回调、租约 fence 和 `execution_boundary === runtime-worker` 的分发；实际 dispatch 在 `app.ts:10047`。
- `app.ts:19718` 的创建会话首消息仍调用旧 `buildModelBackedSessionConversationReply`。
- `conversation-turn-outcome.ts:77` 的 `checkpointStatusFor` 没有生产调用；classifier 用于 `app.ts:4014` 的公开终态投影。持久 checkpoint 的一处最终分支仍是 `app.ts:9783` 的 `waiting_human / completed` 二选一。

因此 doc 145 的“HTTP 使用相同 protected coordinator”描述应收窄为“HTTP messages 复用了内层回合主体”。有 HTTP 租约不代表已经复用了 Runtime Worker 分发边界。

风险是不同入口对相同 Session 的执行位置、取消和结果分类不一致。本轮没有穷举实际 Provider 失败矩阵，所以不把“每次 Provider 失败都被记成 completed”当作已复现事实。

验收要求：HTTP、SSE、首消息、恢复四入口统一到同一执行协调器；正常完成、失败、取消、预算耗尽、待审批、证据不足六种结局，检查 API、checkpoint、持久数据与 UI 的一致性。Runtime Worker 边界不能被入口选择绕开。

### F3 · 中高优先级：容器生命周期仍有旁路，且共享 helper 改写应用参数（R/S）

改进：Conversation command、Skill、Artifact 已可使用共享 helper；取消可传 signal，清理失败可见。

剩余问题：

- `docker-container-lifecycle.ts:85` 对全部参数执行 `.filter(value !== '--rm')`，会删除镜像名称之后合法的应用参数。本轮 `echo --rm` 探针确认被改成 `echo`。（R，Docker CLI mock）
- `workspace-service-runner.ts:126` 仍独立执行 `docker run -d`、`--network bridge`、完整工作区挂载；`182`、`241` 的清理 catch 吞掉错误，后续仍可记录 stopped。（S）
- helper 对 “No such container” 的有限重试，不是持久回收器；不能据此证明更晚的 create 或控制面重启后没有孤儿容器。（S，未执行真实 late-create）

验收要求：统一短任务和长驻服务的生命周期，但区分其保活语义；显式划分 Docker options / image / application argv；回收基于 owner、label、lease，清理失败状态可恢复且不能伪装已停止。

### F4 · 高优先级：public 网络与凭据隔离只完成部分入口（S）

`execution-permission-contract.ts:38` 仍把 `public` 映射为 `public_unrestricted`。Runtime Worker 已有 `firewall_allowlist` 和生产限制，但不能把它等同于所有 Command/Skill/Artifact/Service 已受同一出站防火墙约束。Service 的 bridge 路径是明确例子。

Runtime command 使用 argv + `shell:false`、限制环境是改进；`node-provisioner.ts:832` 起仍有 provider credential env-file 注入流程。这不等于已观察到密钥泄漏，但“凭据不进入模型可执行环境”的边界尚未按 doc 144 完成。

验收要求：逐入口记录实际文件/网络/凭据契约；受限 public 默认走确认过的 firewall namespace，测试 DNS、重定向、元数据/私网/宿主地址；用受限短期代理凭证替换原始 Provider key，并做重启、撤销和工具可见环境测试。

### F5 · 中高优先级：16 KiB 回读仍有不可读页与跳页（R）

位置：`conversation-tool-result-reader.ts:10`、`:51`、`:63`。

1. `pageBytes` 默认 16 KiB，但响应 JSON 上限 20 KiB；canonical JSON 再放入响应字符串会二次转义。50,000 个反斜杠的结果在默认请求下返回 `tool_result_page_too_large`。**硬上限仍在工作，坏的是合法数据默认不可读，不是上限失效。**
2. page 1 请求 128 bytes，page 2 请求 256 bytes，分页网格改变，拼接会丢区间；返回值没有固定 page_bytes / offset 帮助调用者识别该变化。探针确认 `contiguous=false`。

验收要求：分页身份绑定 digest + 固定边界或字节 cursor；按最终序列化成本构造可读取页面；覆盖反斜杠、控制字符、Unicode 和跨页拼接。不能以调高常数代替协议稳定性。

### F6 · 中高优先级：上下文来源、裁剪存档与回读预算不完整（S）

- `conversation-provider.ts:2445` 的摘要只排除 `origin=control_plane`，没有排除 `origin=context_snapshot`。摘要仍可能被再次列为 user 要求；canonical `user_messages` 已有过滤，两个逻辑不能混为一谈。
- `:2888` 非阻塞观察工具集合没有 `tool_result_read`；`:4489` 的预算只排除 cached replay，没有把一般结果回读作为独立预算。
- history 中的提前裁剪与 compression snapshot 分开实现，尚不能证明所有裁剪都立即形成完整可定位存档。
- 本轮看到摘要保留完整用户行和可信 locator 的逻辑，不能继续笼统描述为“所有第 500 字符后的约束一定丢失”；应验证具体裁剪入口、存档和可读性整条链。

验收要求：唯一来源分类、裁剪即存档、回读独立但有界的预算；观察失败可恢复，不应无条件把缺失证据当成功。测试反复压缩后系统指令/摘要不冒充用户原话。

### F7 · 中高优先级：完成证明与质量评测存在弱判定（S）

- `conversation-provider.ts:3098` 的授权失败消除逻辑接受任何后续成功的 `workspace_apply_operations`，没有绑定原失败目标。写 B 成功不能证明写 A 已完成。
- `evaluation/harness-quality-evaluator.ts:129` 的引用检验主要为上游与最终文本都 `includes(reference)`；不能验证同一引用上的陈述是否正确、是否使用绑定版本的事实。
- evaluator 的 final-result 判定没有纳入 verification.status；`:167` 允许以 artifact.name 匹配预期路径，实际读文件走 metadata 的发布路径，两者没有强制相等。
- 没有配置预期产物时，不会产生交付文件检查。它不能替代“这类任务必须交付指定文件”的任务级契约。
- `planner-quality-evaluator.ts:63` 之后可以对 normalized DAG 做 mutation；这些负例证明门禁能拒绝特定结构，不代表真实 LLM 能主动做出正确拆解。

应保留已有真实字节/hash/size 校验和 DAG 版本绑定，不要推倒重写。补齐任务预期、实际路径、生产节点、result digest、verification 和语义引用的一致性；录制真实模型轨迹，分离 deterministic 协议测试与 Planner/汇总/内容质量测试。

## 6. 对旧结论的修正

| 旧说法或容易产生的理解 | 本次复核结论 |
|---|---|
| HTTP 已完整统一到受保护协调器 | 仅 messages 内层复用；首消息旧入口、Worker dispatch 外层仍需统一。 |
| outcome 闭集定义意味着终态统一完成 | 类型和投影已有，持久 checkpoint 映射接线未闭环。 |
| 共享 path guard 意味着 TOCTOU 已解决 | 静态路径约束改善，Windows 父目录替换探针仍越界。 |
| 16 KiB 页面已经是稳定分页 | 提高上限属实；编码成本与请求间页大小变化仍破坏回读。 |
| 多 Agent 父子取消完全未实现 | 不成立。`agent-dag-runner.ts:221` 已有树级取消；9 个定向测试覆盖继承/取消/重试计账。所有 Conversation 入口的端到端传播仍待验。 |
| MCP 默认继承整个 process.env | 当前 `mcp-host.ts:242` 是 SDK 默认环境加显式模板配置；应审计显式配置权限，不能误报整体继承。`callTool` 接口仍未接收上层 AbortSignal。 |
| 没有 CI 或评测基础设施 | 不成立。已有测试任务与 evaluator；缺的是绑定当前版本、足以支撑真实质量结论的证据。 |
| doc 144 四阶段结束可以按预测加到 85 | 不能。预测是排期假设，必须由实施和对抗验收兑现。 |

## 7. 向各 Harness 借鉴什么

| 框架 | 本轮复核材料 | 值得借鉴 | 避免错误类比 |
|---|---|---|---|
| Codex | 官方 app-server / subagents / sandbox 文档（D） | thread / turn / item 生命周期；明确 interrupt 与 terminal status；边界作用于派生命令；恢复与工具进度是协议事件。适合指导统一执行协调器和 UI 状态。 | 本轮没重跑 Codex，也没重审全部 Rust 源码；84.2 为 doc 143 基线。公开事件不意味着展示私有思维链。 |
| Hermes | `38c289c0` 的 conversation_loop.py、config_defaults.py（S） | 压缩暂停/耗尽/取消分开分类，保留真实请求压力与恢复状态。适合完善长任务压缩和 provider 恢复。 | 默认 backend=local、approval mode=smart；不能将“有审批”当成所有路径都有 OS 强隔离。 |
| DeepSeek Harness | `00102833` 的 tool-workflow 与 sandbox profiles（S） | 工作流错误分类、后台 job ownership、文件策略统一为 sandbox profiles。 | workflow parallel 文档明确 throwing thunk 可返回 null，调用者仍需检查；读取根目录/网络的策略也不能照搬为严格租户隔离。不能把其 workflow 直接等同于 My Mate durable DAG。 |
| pi agent | `81274f0e18279035abee8c590867a8064665846a` 的 agent-loop.ts（S） | 明确的内层工具轮次、外层 follow-up、steering、context transform、abort 参数传递；有助于减少 My Mate 的入口特例。 | pi 核心 loop 不是完整的持久 DAG / 多租户 / 桌面平台。本轮不虚构一个与 doc 143 同口径的九维总分。 |

这轮更适合学习共同原则：单一回合协调器、明确终态、执行边界不可绕过、结果有身份且能可靠回读。继续堆更多工具或 Agent 数量不能直接解决这些问题。

外部资料：

- [Codex app-server](https://developers.openai.com/codex/app-server)、[subagents](https://developers.openai.com/codex/subagents)、[sandboxing](https://learn.chatgpt.com/docs/sandboxing)。
- [Hermes conversation loop](https://github.com/NousResearch/hermes-agent/blob/38c289c0/agent/conversation_loop.py)、[defaults](https://github.com/NousResearch/hermes-agent/blob/38c289c0/hermes_cli/config_defaults.py)。
- [DeepSeek Harness workflow](https://github.com/deepseek-ai/deepseek-harness/blob/00102833/packages/workflow/tool-workflow/src/index.ts)、[sandbox profiles](https://github.com/deepseek-ai/deepseek-harness/blob/00102833/packages/sandbox/sandbox-local/src/profiles.ts)。
- [pi agent loop](https://github.com/badlogic/pi-mono/blob/81274f0e18279035abee8c590867a8064665846a/packages/agent/src/agent-loop.ts)。

抓取时间、原始 URL、内容 SHA256 见 `output/harness-rescore-20260924/external-sources.json`。Codex doc 143 源码基线为 `40eac3ce`，本轮对照的是当前官方文档，未把二者混称为同一次源码验收。

## 8. 下一轮建议顺序与关单条件

沿用 doc 144 工单编号，不按预估分数关单。以下是建议，不表示本轮已修改产品代码。

| 顺序 | 工单 | 落地边界 | 关单证据 |
|---|---|---|---|
| 1 | C-04 / C-07 | 先堵路径竞态，再统一写/删/改名/读取边界 | 本轮失败探针转绿；真实 Windows junction / hardlink / 并发替换与容器场景通过 |
| 2 | C-09 / C-18 | 所有入口使用同一协调器；outcome 真正决定持久状态；保留 Worker 分发 | 四入口 × 六结局矩阵；取消/租约丢失/重启不假完成 |
| 3 | C-05 / C-06 / C-17 | Service 与短任务生命周期收敛；修复 argv；持久回收 | 参数保真、忽略 SIGTERM、late-create、清理失败、重启回收的真实 Docker 验证 |
| 4 | C-08 / C-20 / C-22 | 统一网络限制和凭据边界，再设置多租户默认 Worker | 每个执行入口的文件/网络/密钥攻击矩阵；显式放宽需留审计 |
| 5 | C-12 / C-21 / C-10 / C-11 | 稳定回读、裁剪存档、消息来源、目标绑定的错误消除 | 跨页重建 digest 一致；转义/Unicode 可读；回读不挤占必要写入；A/B 目标不混淆 |
| 6 | C-14 / C-15 / C-16 / C-19 | 实际 Planner、引用归因、交付内容、Memory 和真实轨迹回放 | 协议/内容双门禁；真实模型脱敏轨迹；足够规模的检索集和失败样本 |
| 7 | C-01 / C-23 / C-24 / C-25 / C-26 | 版本和证据绑定；补 Agent/扩展/Windows 验收；最后重评 | 干净 commit、测试 manifest、安装包 hash、Provider + restart + Electron E2E 相互对应 |

C-01 的变更归属梳理应从第一步开始，最后完成发布绑定；它不应成为推迟已复现安全修复的前置阻塞。C-23 无需重写已有 DAG cascade，应补齐 Conversation→子任务的入口矩阵。

## 9. 可复核证据

根目录：`C:/project/my-mate/output/harness-rescore-20260924/`。

| 文件 | 内容 |
|---|---|
| `scorecard.json` | 每维权重、原分/现分/竞品分、精确总分及显示舍入值 |
| `review-manifest.json` | HEAD、分支、工作区状态行数与关键被审源码 SHA256；不是完整可重建补丁 |
| `focused-tests.log` | 130 个定向测试通过 |
| `plugin-tests.log` | capability-plugin-host 与 plugin-package-store 的 10 个测试通过 |
| `dag-targeted-tests.log` | agent-orchestration 的 9 个继承、取消与计账测试通过 |
| `typecheck.log` | Control Plane `npm run check` 输出，进程退出码 0 |
| `review-probes.mts` / `probe-results.json` | 四项缺陷的隔离夹具与观察结果；探针输出是缺陷观测，不是通过报告 |
| `external-sources.json` | 竞品资料 URL、抓取时间与 SHA256 |

复跑命令（目录 `services/control-plane`）：

```powershell
npm run check
node --experimental-sqlite --import tsx --test --test-force-exit test/conversation-coding-workspace.test.ts test/docker-container-lifecycle.test.ts test/provider-loop-unification.test.ts test/conversation-turn-outcome.test.ts test/workspace-path-guard.test.ts test/conversation-tool-result-reader.test.ts test/harness-quality-evaluator.test.ts test/planner-quality-evaluator.test.ts test/subagent-provider.test.ts test/agent-dag-file-evidence.test.ts test/agent-result-protocol.test.ts test/skill-host.test.ts
node --experimental-sqlite --import tsx --test --test-force-exit test/capability-plugin-host.test.ts test/plugin-package-store.test.ts
node --experimental-sqlite --import tsx --test --test-force-exit --test-name-pattern 'cancellation|persistent lease|inherits|inheritance|without double counting' test/agent-orchestration.test.ts
node --experimental-sqlite --import tsx ../../output/harness-rescore-20260924/review-probes.mts
```

结论的适用范围是本 manifest 对应的当前实现。若源码继续变化，先检查 hash，再使用上述结果；不要把 149 个本地定向测试写成“完整生产 E2E 已通过”。
