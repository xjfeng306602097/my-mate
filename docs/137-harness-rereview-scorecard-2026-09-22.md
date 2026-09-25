# My Mate 新一轮 Harness 评审与评分

日期：2026-09-22。主审统筹；三个 gpt-6-astra 独立复核执行/上下文/DAG、权限/扩展/Memory/发布，以及 DeepSeek Harness 固定源码。

## 结论

**My Mate 当前工程成熟度约 77/100（沿用上一轮权重，计算值 76.7）。已具备完整 Agent Harness 的核心架构和可运行闭环，但没有证据证明它与 Codex 等产品具备相同的真实任务成功率或长期生产可靠性。**

相对 docs/135 的 68.8，本轮上调 7.9 分。增分来自实际修复与同源验收，不来自增加模块。当前优势是持久 DAG、预算/租约/上游版本绑定、权限治理和产物审阅闭环；主要短板是轮内信息保真、工具执行生命周期、真实规划/汇总质量、工程复杂度与长期生产证据。

这里纠正上一轮报告的表述：“可复现发布”目前准确含义是**可追溯、可核验来源的候选构建**。源树/锁文件/安装包/验收哈希绑定已经成立，但尚未证明两次独立构建产生相同二进制；浮动容器基础镜像与系统依赖仍影响严格重建一致性。

本轮只做评审和最小复验，不修改产品代码。

## 基线与证据口径

- My Mate：干净候选 `6506e8dadc2c2ba140c3d0a444525671139129c3`，路径 `C:/project/my-mate/tmp/harness-release-candidate-20260922`。核对候选已跟踪的 apps/services/packages/scripts/schemas/openapi 文件，当前原工作区的同名文件内容无差异；原工作区本身仍有继承的未提交工作，不能宣称整个原仓库已干净。
- 复用并核查最新绑定证据：全量 check/test/build，Control Plane 224 个测试文件通过，真实 Docker 权限/网络与进程重启，DeepSeek/Quya 真实短工具调用，实际 Electron 操作；本次不无意义地重跑全部测试。
- Codex：本次实际取得的官方 App Server、Subagents、Sandbox、Skills/Plugins 文档。未运行竞品验收，未审完 CLI 全源码；Codex CLI 是开源项目，不沿用“闭源所以不能查”的错误。
- Hermes：官方文档及固定源码 `836b5f8253d27fee79b4f833bc43624f06a890b3`（由本次官方仓库 commit feed 解析，随后按 SHA 取源码）。未运行其测试。文档为当日抓取，可能与源码更新存在时间差。
- DeepSeek Harness：本地 `C:/project/deepseek-harness`，origin 指向 `deepseek-ai/deepseek-harness`，固定 `47f943859bef60e4160492346772ded9b24f765a`（2026-08-13）。未更新、未运行其测试，**不是其 9 月最新版本的结论**。
- 原始页面、源码快照和本轮复验在 [取证目录](C:/project/my-mate/output/harness-rereview-20260922)。测试真实网络、真实 OS/容器、真实 UI 与 deterministic Provider 分开标识。

## My Mate 评分

沿用 docs/135 的八维权重以便比较。0=已确认缺失/不可用；1=零散实现；2=基础链路；3=完整主链但有重要边界缺口；4=较完整机制并有对应验证；5=持续、代表性生产证据与异常边界都成熟。半分仅表达工程判断，非统计精度。未知不按 0 计算；安全缺陷不能由其它维度高分抵消。

| 维度 | 权重 | 上轮 /5 | 本轮 /5 | 本轮加分及保留扣分 |
|---|---:|---:|---:|---|
| 隔离与权限 | 20 | 3.5 | **4.0** | 统一有效契约与真实网络/只读/范围写验证；Skill/Artifact 超时生命周期仍未闭环 |
| 上下文工程 | 15 | 3.0 | **3.5** | 5 KiB 最终工具 JSON 硬限、完整 Action 回读落地；轮内摘要仍可能丢约束和 locator digest |
| 执行与编排 | 15 | 4.0 | **4.0** | 多 Agent、并行 join、门禁、预算/lease/fencing 扎实；真实 Planner 和最终事实质量评测不足 |
| 工具与扩展 | 12 | 3.5 | **4.0** | MCP、Skill、Plugin 实际接线、授权/版本/digest；异常生命周期和生态兼容证据不足 |
| 持久化与恢复 | 12 | 3.5 | **4.0** | 真进程恢复、receipt 重连、防重放与版本约束已验收；兼容退出、历史修复仍有条件 |
| 工程健康度 | 10 | 2.5 | **3.5** | 干净候选、全量门禁、原始证据绑定；超大模块、浮动依赖、签名及安装升级仍需收敛 |
| Memory | 8 | 3.5 | **3.5** | 真实检索路径的范围/中文/过期/更新测试；六个小语料案例不能证明生产语义召回质量 |
| 产物交付 | 8 | 4.0 | **4.0** | 生成/预览/Diff/原生确认保存/重启恢复跑通；仍缺安装器升级和 legacy awaiting_acceptance 正向桌面场景 |
| 加权合计 | 100 | **68.8** | **76.7 ≈ 77** | 计算方式：Σ(权重 × 维度分 / 5) |

不因“测试全绿”自动上调到 90：固定场景测试证明覆盖场景成立，不证明所有长任务、第三方扩展和模型输出都正确。

## 与三类 Harness 的比较评分

下表是**本次可见能力的设计/实现判断**，非同一测试集排名，也不直接与上表工程验收总分混算。R=本地实现及运行证据；S=已读源码，未实跑；D=已读官方文档；U=此次证据不足，不能据此判断有无。只给可见维度分，不把 U 当 0，也不按不同分母拼凑竞品总分。

| 能力 /5 | My Mate | Codex | Hermes | DeepSeek Harness 固定版 |
|---|---|---|---|---|
| Agent loop 与执行生命周期 | **4 R** | **4 D**：Thread/Turn/Item、steer/interrupt/resume 语义明确 | **4 S/D**：共享 AIAgent，多入口复用 loop 与阶段模块 | **4 S**：流式循环、pre-step、request-error 策略接线 |
| 上下文压缩与输出治理 | **3.5 R**：硬限/回读强，轮内保真有缺口 | **4 D**：压缩、持久历史与状态通知；未测保真率 | **4 S/D**：工具剪枝、首尾保护、摘要、失败/超时处理；仍为有损压缩 | **4 S 压缩 / 3.5 S spill**：配对与持久 surface；spill 是 best effort |
| 多 Agent 委派协作 | **4 R**：角色/授权/预算/任务结果协议 | **4 D**：spawn/follow-up/wait、线程控制、父权限继承 | **4 S**：后台子代理、并行、嵌套深度、steer/stop、子上下文/能力限制 | **4 S**：可继续子代理、followup/report/interrupt、冷恢复、lineage |
| 持久 DAG 状态机 | **4 R**：显式图、join、lease/fence、预算与恢复 | **U**：不能把线程委派等同持久 DAG，也不能据文档缺项判没有 | **U**：委派树不等于图级事务恢复，未完成等价验证 | **U**：有 parallel/pipeline workflow，未证明等价的图级恢复 |
| 会话持久化与恢复 | **4 R** | **4 D**：resume/fork、持久日志和终态事件 | **3.5 S/D**：SQLite/FTS5、会话 lineage；未验证等价 receipt/图恢复 | **4 S**：连续 append、commit/cursor、interrupted closers、revision 校验 |
| 执行隔离与权限 | **4 R**：Docker/网络强制边界；清理缺口见下文 | **4 D**：平台原生 sandbox、子命令继承、审批与权限分离 | **3.5 D/S**：审批/文件防护、多种执行后端；实际边界取决于后端 | **Linux/macOS 写限制 4 S；Windows 2.5 S**；该 local sandbox 不限制网络，不能称全面隔离 |
| 跨会话 Memory | **3.5 R**：丰富治理与真实检索；业务质量不足 | **U**：本次未审专门 Memory 闭环；不代表不存在 | **4 S/D**：有界持久记忆、用户画像、会话搜索、可替换 provider | **U**：持久 session 不直接等同长期语义 Memory |
| Skills / MCP / 扩展 | **4 R/S** | **4 D**：技能与插件/MCP 组合、发现/加载流程 | **4 S/D**：技能学习、插件 hooks、memory/context provider 扩展 | **4 S**：能力服务边界、skill catalog/load、MCP 与有限重连 |

相同的 4 分不表示相同性能或故障率，特别是 D/S 与 R 的证据强度不同。当前可以比较设计特征，不能给出“Codex 92、Hermes 89、My Mate 77”的全局排行榜；那需要统一模型、任务集、工具、预算、硬件及故障注入后实测。

### 最值得学习什么

- **Codex：执行生命周期和交互协议。** 用户切换线程、追加信息、打断、批准、恢复，应能沿一套 Thread/Turn/Item 语义解释。My Mate 已有相应机制，但 Provider 双循环、DAG、checkpoint、桌面状态的联动复杂度仍高。官方同时明确 App Server 命令/WebSocket 存在实验性边界，不把整个 Codex 当成无条件生产满分参照。
- **Hermes：共享核心和记忆/技能使用闭环。** CLI、Gateway、Cron 共享 AIAgent；首尾保护和压缩失败处理已写入实际 loop。记忆是有界 MEMORY.md/USER.md、session search 与 provider 扩展的组合；“自我学习”来自具体写入/回读流程，不能当成模型质量已证明。其源码也很大，不能因拆了模块就认定维护成本低。
- **DeepSeek Harness：可组合能力和持久请求重建。** pre-step/request-error、surface replacement、session commit/cursor 等协议有清晰边界。My Mate 的输出硬上限及图级恢复不是天然落后于该固定版；不应为了模仿目录数量重建框架。
- **My Mate：持久 DAG 与交付治理。** 上游类型/版本绑定、歧义副作用转人工、预算及 lease、产物审阅保存是明确特色。这些证明机制较完整，尚不证明 Agent 会拆对任务、引用对事实、交付有用成果。

## 本轮确认的剩余问题

### P2-1：轮内压缩会丢关键约束与回读 digest

[conversation-provider.ts:2309](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/conversation-provider.ts:2309) 的 contextSnapshotSummary 将每条消息截为 500 字符，只取最近 20 条对话和 80 条工具动作；工具摘要保存 action ID，却不保留 result_locator.digest。[同文件:2413](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/conversation-provider.ts:2413) 在压力下确实用摘要替换历史前缀；[reader:37](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/conversation-tool-result-reader.ts:37) 读取需要 digest。

本轮从当前源文件抽取实际摘要函数与实际 token limiter，无模块副作用执行：把关键约束放在第 510 字符后，并给工具结果有效形式的 locator，结果为 constraint_retained=false、digest_retained=false、action_id_retained=true。[复验结果](C:/project/my-mate/output/harness-rereview-20260922/context-summary-repro.json)。这是摘要信息损失，原始 Action 未被删除；没有宣称每个真实长任务都会失败。

建议：优先保护显式约束/未完成目标/引用与可恢复 locator；预算不足时保留一个可授权读取的结构化快照，而非只截自由文本。覆盖轮内多次压缩、重启及中间事实回读。

### P2-2：Skill / Artifact 客户端超时不保证停止容器

[skill-script-runner.ts:96](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/skill-script-runner.ts:96) 和 [artifact-worker-runner.ts:263](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/artifact-worker-runner.ts:263) 对 docker run --rm 使用 execFile timeout，finally 只清理宿主目录，没有命名容器和显式强制回收。

隔离、无网络的真实 Docker 最小复验：普通进程响应 SIGTERM 时退出；改成忽略 SIGTERM 后，客户端 timeout 已 killed=true，docker inspect 仍 Running=true。测试最终已强制清理容器。[复验结果](C:/project/my-mate/output/harness-rereview-20260922/docker-timeout-repro.json)。这是同一启动机制的实测，不是完整 Skill/Artifact 请求 E2E，也不是沙箱逃逸。影响包括资源残留，以及获准 public 网络的 Skill 超时后继续执行副作用。

建议复用 [Command 的容器回收路径:952](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/conversation-coding-workspace.ts:952)，补命名/持久身份、timeout/abort/finally 的 stop/force remove，并验收拒绝终止信号和宿主中断。

### 测评缺口：当前 quality evaluator 更接近协议验收

[harness-quality-evaluator.ts:79](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/evaluation/harness-quality-evaluator.ts:79) 检查引用是否在上游 bundle 中，而非最终汇总是否正确使用事实；[同文件:38](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/evaluation/harness-quality-evaluator.ts:38) 和 :101 以 artifact name/path 判交付项，未验证评测产物的真实字节、hash 和内容。

压缩 integration fixture 人工返回正确摘要，并禁用工具；DAG 质量 fixture 手工建拓扑。这些测试有价值，但不是自主规划质量、真实摘要保真或业务交付正确性的证明。**不能从评测缺口反推运行时产物校验也有相同漏洞。**

建议用固定任务集让实际 Planner 生成图；在最终交付文件中校验关键事实/约束/引用、真实文件存在与 hash；加入“错误文件名相同”“上游含引用但汇总丢引用”等反例。再在相同模型与预算下做跨 Harness 比较。

### 工程与生产证据仍需补齐

- 大模块依旧真实存在：app.ts 25,710 行、Studio app.js 27,416 行、conversation-provider.ts 5,256 行、agent-dag-runner.ts 5,569 行。问题是责任交叉与变更影响面，不是行数本身有罪；按 loop transport/压缩/投影、DAG 调度/恢复、UI 状态源逐步切分。
- [relational-cutover.ts:713](C:/project/my-mate/tmp/harness-release-candidate-20260922/services/control-plane/src/relational-cutover.ts:713) 的 relational_only 仍限 conversation。兼容退出必须等待真实观察与备份恢复，不能为评分直接删旧路径。
- 真实历史盘点 31 DAG、32 项空 expected_output，0 项可安全自动修复；应补契约并复核，不伪造成功状态或产物。
- Memory 六例没有覆盖语义改写、近似干扰、否定/冲突事实、长期污染、跨轮收益、生产延迟。
- Electron 验收是 win-unpacked 实际操作，不是安装器升级；未签名、legacy awaiting_acceptance 正向 E2E 与 Docker 重启耐久仍未完成。

## 建议下一轮顺序

| 顺序 | 任务 | 最小验收标准 |
|---|---|---|
| 1 | 轮内压缩事实/locator 保真 | 至少两次轮内压缩及恢复后，尾部约束、中间事实、完整结果授权回读都成立；失败不静默丢约束 |
| 2 | Skill/Artifact 生命周期闭环 | 正常/失败/超时/取消/忽略 SIGTERM 后容器均退出；副作用停止；残留可恢复回收 |
| 3 | 协议 evaluator 升级为最终任务评测 | 真实规划拓扑、最终文件字节/hash、事实引用、交付完整性；错误产物反例必须失败 |
| 4 | 发布、Memory 与长跑证据 | 安装升级/回滚、固定依赖重建差异报告；生产代表性 Memory 语料；真实 Provider 长输出和多次压缩任务 |
| 持续 | 历史契约修复与兼容退出 | 有审计的盘点/复核/迁移；满足观察期与恢复演练才移除兼容路径 |

不建议现在增加更多框架、再造一套 DAG/Memory，或为覆盖清单先做全平台原生 sandbox。优先把既有链路在长任务和失败边界上做可靠。

## 外部来源与关键锚点

均为本轮实际取得并阅读，D/S 不代表完成运行验证。

- [Codex App Server](https://learn.chatgpt.com/docs/app-server)：Thread/Turn/Item，resume/fork/steer/interrupt，compact，终态通知及实验性边界。
- [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)：委派、线程控制、父运行权限继承。
- [Codex Sandboxing](https://learn.chatgpt.com/docs/sandboxing)：子命令的 OS 边界，审批与 sandbox 分离，各平台机制。
- [Codex Skills & Plugins](https://learn.chatgpt.com/docs/skills-and-plugins)：技能、插件及 MCP 的定位。
- [Hermes Architecture](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)、[Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)、[Security](https://hermes-agent.nousresearch.com/docs/user-guide/security)。
- [Hermes loop 固定源码](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/agent/conversation_loop.py)、[compression](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/agent/context_compressor.py)、[delegation](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/tools/delegate_tool.py)、[memory tool](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/tools/memory_tool.py)。delegate :189 深度权限、:241 child skip_memory、:448 steer/stop 控制；不能只描述成一次性 spawn。
- [DSH agent loop](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/core/agent-loop/src/agent.ts#L235)、[compaction](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/compaction/compaction-basic/src/index.ts#L147)、[spill](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/spill/spill-policy/src/index.ts#L138)。
- [DSH sandbox profiles](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/sandbox/sandbox-local/src/profiles.ts#L16)、[Windows ACL](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/sandbox/sandbox-windows-acl/README.md#L9)：AppContainer 是被否决方案；不能把 full enforcement 误读为全盘读/网络均隔离。
- [DSH continuable subagent](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/subagent/subagent/src/continuation.ts#L883)、[session persistence](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/session/session-persistence/src/coordinator.ts#L682)、[workflow](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/workflow/workflow-worker-thread/src/runtime.ts#L401)。

上一轮通过的完整证据见 [落地报告](C:/project/my-mate/output/harness-closure-20260922/closure-report.md)。本轮新发现保存在独立取证目录，不重写上一版发布候选或伪装为其验收记录。
