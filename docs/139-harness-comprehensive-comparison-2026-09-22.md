# My Mate 与 Codex、Hermes、DeepSeek Harness 的综合实现对比

日期：2026-09-22  
用途：交给 Claude 或其他独立评审模型复核。本文是一次新的综合复盘，不沿用上一份报告的总分；此前报告仍保留为历史证据。

## 结论

My Mate 已经具备完整 Harness 的主干：Provider loop、工具执行、权限契约、Skill/Plugin、Memory、Multiple Agent、持久 DAG、产物交付、恢复和质量门禁。它的强项集中在 **持久 DAG 事务语义、桌面产物闭环、跨入口治理和可审计交付**。它的主要短板集中在 **核心模块体量、真实模型语义质量证据、Memory 生产召回证据、安装升级与跨平台隔离收敛**。

按本文的统一权重，My Mate 的名义成熟度是 **80.7/100，合理区间约 76–84**。这个分数反映当前实现和证据，不代表真实任务成功率，也不代表已经达到 Codex、Hermes 或 DeepSeek Harness 的全部产品能力。新的三项修复使它相对上一份 76.7 分的复盘上升，但权重和证据口径有所调整，不能把两个数字当成同一量表的严格时间序列。

三家竞品的名义分数只用于定位设计侧重点，不能做排行榜：Codex **79.0**、Hermes **76.6**、DeepSeek Harness **80.3**。My Mate 与 DeepSeek Harness 的得分接近，但证据结构不同：My Mate 有本地生产代码、226 个 Control Plane 测试文件和真实 Docker smoke；DeepSeek Harness 的判断主要来自固定源码版本，未在本工作区运行其完整测试。Codex 的判断主要来自官方产品文档，能确认产品语义，不能据此推导内部实现细节。

| 结论 | 当前判断 |
|---|---|
| 是否已达到主流 Harness 的架构层级 | **核心架构已达到可比层级**，尤其是执行治理、DAG 和交付；不代表每个维度都领先 |
| 是否已达到 Codex 的交互协议成熟度 | **接近，但复杂度更高**；Thread/Turn/Item 语义、桌面状态和 DAG 状态仍需持续收敛 |
| 是否已达到 Hermes 的 Memory/Skill 自循环能力 | **Skill 接近，Memory 机制完整但质量证据不足** |
| 是否已达到 DeepSeek Harness 的模块化和可替换性 | **功能面接近，模块边界和输出 spill/存储抽象仍弱** |
| 是否可以宣称全面生产成熟 | **不能**；真实 Provider 长任务、安装升级、生产 Memory 语料和跨平台隔离仍缺证据 |

## 1. 取证和评分方法

### 1.1 版本和证据边界

My Mate 评审对象是当前工作区在本轮修复后的源码，前一份干净候选 `6506e8dadc2c2ba140c3d0a444525671139129c3` 作为发布基线；本轮源码、测试和证据摘要见 [`fixes-source-manifest.json`](../output/harness-rereview-20260922/fixes-source-manifest.json)。当前原工作区仍有历史继承改动，不能把工作区状态描述成干净提交。

| 对象 | 版本/来源 | 证据级别 | 限制 |
|---|---|---|---|
| My Mate | 当前工作区；前一候选 `6506e8d…`；本轮源码 manifest | R：源码、测试、真实 Docker、桌面历史证据 | 本轮未重新打 Electron 安装包；当前源码尚未形成新的干净发布提交 |
| Codex | 官方 OpenAI 文档：App Server、Sandboxing、Skills/Plugins、Subagents | D：官方产品语义 | 没有把产品文档当作内部源码；本轮没有用统一任务集跑 Codex |
| Hermes | 官方文档 + 固定源码 `836b5f8253d27fee79b4f833bc43624f06a890b3` | S/D：源码和官方文档 | GitHub 当前 `main` 提交元数据已更新到 `571ceec…`，本报告没有把未抓取的最新源码混入固定版本结论 |
| DeepSeek Harness | 本地仓库 `C:/project/deepseek-harness`，固定 `47f943859bef60e4160492346772ded9b24f765a` | S：源码快照 | 这是 2026-08-13 的本地版本，不代表 9 月最新主分支；本轮没有运行其完整测试 |

`R/S/D` 的意义是证据来源，不是能力等级。相同的 4 分，如果一个来自 R、另一个来自 D，可信度不同。`U` 表示关键能力尚未确认；表中带 U 的数值是用于情景计算的暂估值，不是已经测得的能力分，应允许独立评审者删除或替换。

### 1.2 统一量表

每个维度按 0–5 评分：

- **0**：确认缺失或不可用。
- **1**：零散代码，没有可依赖主链。
- **2**：基础主链存在，但关键边界缺失。
- **3**：完整主链可用，重要生产边界仍缺。
- **4**：机制较完整，有针对性验证和失败处理。
- **5**：有代表性生产证据、异常注入、跨平台/升级/长期运行证据。

分数不是统计值。它只能表达当前证据支持的工程判断。未知不自动记 0；安全边界、数据丢失和错误成功状态不能被其它维度抵消。

## 2. 综合评分

权重专门提高了 Agent loop、Multiple Agent、DAG、上下文和权限的比重；Artifacts 的权重较低，因为 Codex CLI 和 Hermes CLI 的产品定位并不等同于桌面产物平台。

| 维度 | 权重 | My Mate | Codex | Hermes | DeepSeek Harness |
|---|---:|---:|---:|---:|---:|
| Agent loop、取消与执行生命周期 | 20 | **4.1 R** | **4.6 D** | **4.2 S/D** | **4.4 S** |
| Multiple Agent 委派与协作 | 12 | **4.2 R** | **4.5 D** | **4.2 S/D** | **4.3 S** |
| 持久 DAG / Workflow | 15 | **4.4 R** | **2.7 U/D** | **3.0 S/D** | **3.7 S** |
| Context、Compaction、输出治理 | 12 | **3.9 R** | **4.1 D** | **4.3 S/D** | **4.4 S** |
| Memory 召回与记忆生命周期 | 10 | **3.5 R** | **2.8 U/D** | **4.2 S/D** | **2.8 U** |
| Skill、Plugin、MCP 和扩展 | 10 | **4.1 R** | **4.6 D** | **4.1 S/D** | **4.3 S** |
| 执行隔离、网络和权限 | 12 | **3.9 R** | **4.7 D** | **3.5 S/D** | **4.2 S** |
| Artifact、文件交付和桌面体验 | 4 | **4.5 R** | **2.5 D** | **3.0 S/D** | **3.4 S** |
| 评测、可观测性和发布证据 | 5 | **3.5 R** | **3.8 D** | **3.0 S/D** | **3.7 S** |
| **加权总分 / 100** | **100** | **80.7** | **79.0** | **76.6** | **80.3** |

这些数字不能回答“哪个 Agent 在相同任务上更聪明”。要回答那个问题，必须固定模型、工具集、上下文上限、网络、硬件、超时、任务集和评分器，再做重复实验。本文只比较 Harness 的机制和已见证据。

### 2.1 权重敏感性与未知项

上表更接近 **My Mate 产品目标下的适配性评分**，不能当作中立的行业成熟度排行榜。持久 DAG、长期 Memory 和桌面 Artifact 不一定是所有被评产品的核心目标；没有找到等价机制，也不能推出产品能力不足。尤其是 Codex 的 DAG/Memory、DeepSeek Harness 的 Memory，证据不足以支持精确数值判断。

为展示权重的影响，另取六个维度：Agent loop、Multiple Agent、Context/输出治理、扩展、隔离权限、评测发布；排除 DAG、Memory 和桌面 Artifact，保留原权重比例，再按总权重 71 归一化到 100：

| 对象 | 九维产品适配暂估 | 六维敏感性计算 |
|---|---:|---:|
| My Mate | 80.7 | 80.1 |
| Codex | 79.0 | 89.2 |
| Hermes | 76.6 | 80.0 |
| DeepSeek Harness | 80.3 | 85.7 |

这组结果只是同一套人工维度分的重新加权，不是第二次独立验证。它说明“谁领先”对任务定位非常敏感；两组总分均不能证明 My Mate 全面超过任何竞品。所有小数仅为计算结果，不代表测量精度。本文所列 My Mate 的 76–84 区间是主观不确定性范围，不是统计置信区间；其余产品也不应按单点差值排序。

## 3. Agent loop：My Mate 的主链已经完整，但复杂度最高

### 3.1 My Mate 的实际 loop

My Mate 同时保留 generate 和 stream 两条 Provider 路径，核心状态包括：Provider route、上下文组装、自动 Memory recall、Skill 激活、工具调用、required tool 兼容重试、继续轮次、语义修复、预算、超时、取消、桌面审批和最终 completion contract。

```mermaid
flowchart TD
  A[Session / Turn] --> B[ContextEngine]
  B --> C[Provider request]
  C --> D{Text / Tool call / Error}
  D -->|Tool call| E[Conversation Action]
  E --> F{Local / Skill / Artifact / Desktop approval}
  F --> G[Tool result + digest]
  G --> H{Budget / pressure / cancellation}
  H -->|continue| C
  H -->|compact| I[Context Snapshot Action]
  I --> J[tool_result_read pagination]
  J --> C
  D -->|final| K[Completion contract + Session projection]
  D -->|error| L[Checkpoint / resumable interruption]
```

当前 loop 的成熟点：

- 真实工具调用先进入持久 Action，再由结果进入下一轮；结果可以通过 Action ID 和 digest 进行授权分页读取。
- Provider compatibility retry 能处理 DeepSeek thinking mode 不接受 required `tool_choice` 的情况，并记录重试证据。
- `AbortSignal` 已从 Conversation turn 传递到 Artifact 的提取、生成和渲染入口；Skill 和 Artifact 共享容器生命周期 helper。
- 预算耗尽、Provider 错误、取消和工具失败都需要明确 completion contract，不能把半成品伪装成 completed。
- 重启和 WebSocket 重新连接使用持久 receipt、checkpoint 和 turn lease，而不是只依赖进程内 Promise。

### 3.2 本轮修复的 loop 缺口

之前的摘要逻辑会把用户消息截成 500 字符，只保留 Action ID 而丢掉 locator digest。本轮改为：

- 从 canonical Session message 保存完整用户原文游标；即使 ContextEngine 之前已经裁剪 Provider 输入，快照仍能找回原始消息。
- 从当前 Session 的已完成 Action 重新读取结果，再计算 `dependencyResultFieldDigest`；不信任模型输出中的 digest。
- 把 Context Snapshot 保存为内部 Action，由已有 `tool_result_read` 做同 Session、同 Workspace、digest 校验和分页回读。
- 多次压缩保留上一快照 locator，但给内部摘要设置结构标记，避免摘要递归成为下一次用户原文。
- generate/stream 两条 loop 都覆盖第 510 字符后的约束、24KB 原文分页、多次压缩、跨 Session 拒绝、伪造 digest 和重新加载持久记录后继续。
- 内部 Context Snapshot 不计入工具调用预算，也不出现在公开 Action 时间线；最近 Action 分页遇到内部快照时回退到过滤后的完整列表。

这使 My Mate 在“可恢复上下文”上接近 DSH 的 spill/locator 思路，但仍不是同一个实现：DSH 的 spill 是独立能力族，My Mate 目前把回读建立在 Conversation Action 上。

### 3.3 Codex、Hermes、DeepSeek Harness 的差异

**Codex** 的公开交互语义以 Thread、Turn、Item 为中心，支持 resume/fork/steer/interrupt/compact 和终态通知。它的优势是“一个用户可理解的执行生命周期”：追加输入、转向、打断、恢复都能归属于同一个 Thread/Turn。My Mate 已实现类似能力，但还要协调 Provider loop、Session、AgentRun、DAG node、checkpoint 和桌面事件，因此状态面更宽，出现“公开投影漏出内部 Action”这类边界回归的概率更高。

**Hermes** 的共享 AIAgent loop 将 CLI、Gateway 和 Cron 复用同一执行核心；工具前后处理、压缩、失败/超时状态和委派模块集中在 Agent 侧。它的优势是入口复用和 loop 叙事简单。My Mate 通过 Control Plane/Runtime Worker/桌面桥接实现更强治理，但核心 app.ts 和 conversation-provider.ts 仍然很大，loop 责任边界还不够窄。

**DeepSeek Harness** 将 loop、compaction、spill、session、subagent 和 workflow 拆为 Cordis Service Definition/Package，强调可替换实现、request error/pre-step、continuation 和持久 cursor。My Mate 的 DAG 事务能力更深，但通用 Context/Output 机制的独立模块化仍弱。

### 3.4 Loop 评分结论

My Mate 的 loop 不是“没有 loop”，而是“主链很完整，边界状态多”。本轮后给 4.1：核心流程、取消、压缩、恢复和容器取消都有证据；没有给 5 的原因是仍缺真实 Provider 的长输出、多次压缩、网络抖动、跨进程并发和桌面安装版本的全链路证据。

## 4. Multiple Agent：委派已经是执行系统的一部分

### 4.1 My Mate

My Mate 的 Multiple Agent 不是简单并发 `Promise.all`，而是 Agent Definition/Version、Binding Snapshot、AgentTask、AgentRun、AgentDag、Budget Reservation、Execution Lease、Fencing Token、Result Binding 和 Evidence 的组合。关键保证包括：

- 每个节点绑定 Agent 版本、角色、工具和能力，不随目录当前版本漂移。
- 任务预算、并发、租约和 fencing token 在持久层控制；过期 owner 不能写入新的 DAG 状态。
- 上游结果用 result ID、state revision、producer node/task、digest 和生成时间绑定。
- join 节点能等待 all/any 等策略，并把依赖事实传给汇总节点。
- 任务失败、暂停、人工 Gate、取消和恢复都能保留中间状态。

主要风险是责任层很多：Session、AgentRun、NodeRun、Task、Action、Checkpoint、DAG Event 之间如果没有单一投影规范，UI 和恢复代码就会重复解释状态。本轮已有 task-attention、DAG session status 和公开投影，但仍应继续减少状态源。

### 4.2 对比

- **Codex** 的 subagent 语义提供 spawn、follow-up、wait、steer、interrupt、resume 和父运行权限继承。它在交互控制上成熟，但公开文档没有证明一个等价的持久 DAG、all-join 事务和上游 result version 协议。
- **Hermes** 的 delegate tool 支持后台子代理、递归委派、子上下文、深度和权限限制，且可以 steer/stop；它更像持久委派树，而不是 My Mate 的图级事务执行器。
- **DeepSeek Harness** 的 continuation、subagent lineage、follow-up/report/interrupt 和 workflow worker 提供强组合能力；它的模块化更好，但本地固定版本证据没有证明与 My Mate 同等的租约 fencing 和交付治理。

### 4.3 Multiple Agent 评分结论

My Mate 给 4.2：真实执行和恢复语义较完整；Codex 4.5 反映交互控制成熟，不代表有持久 DAG；Hermes 4.2 反映委派和自循环；DSH 4.3 反映 continuation、workflow 和模块可替换性。My Mate 后续应优先减少状态解释重复，而不是继续增加 Agent 类型。

## 5. DAG / Workflow：这是 My Mate 最明显的差异化能力

### 5.1 My Mate 的强项

My Mate 有显式 DAG Definition、Node、Edge、Join、Agent Selector、Permission Ceiling、Expected Output、Dependency Result Binding、Event Store、Lease、Budget 和 Recovery。它能表达：

- 并行研究分支与 all-join 汇总。
- 版本绑定的上游结果和 digest 验证。
- 任务取消、陈旧写入拒绝、重启后重新取得 lease。
- 历史 DAG 只读盘点、Reviewer 修复计划、apply 前版本/预算/租约复核。
- Planner Draft 到规范化 DAG 的编译链。

本轮新增 `evaluatePlannerQuality` 真实调用 Planner、DAG 编译和 normalize，再检查任务覆盖、依赖、并行、Agent 能力；变异测试覆盖遗漏任务、错误依赖、并行被串行化、未指派 Agent 和 denied tool。

### 5.2 与竞品的边界

Codex 的公开主模型是 Thread/Turn/Item/Subagent，适合交互式编码执行。不能因为它没有公开 DAG API 就判定缺陷，也不能把 subagent 树直接等同于 durable DAG。它的优势在 turn steering 和用户交互，My Mate 的优势在图级事务和结果治理。

Hermes 的 delegate/background task 和 session lineage 适合个人 Agent 长期运行，但本次固定源码和文档没有看到与 My Mate 同等的 DAG event/lease/fence/all-join 合约。它更简单，也更少图级状态。

DeepSeek Harness 有 workflow、plan、goal、subagent、continuation 和 worker thread。它的模块化 workflow 更接近可组合 Harness，但当前固定源码证据不能证明完整 DAG 恢复、节点结果版本绑定和交付文件内容门禁。

### 5.3 DAG 评分结论

My Mate 给 4.4，是其评分较高的维度之一。扣分来自三个事实：Planner 的确定性规则质量门禁还不是开放式真实模型 benchmark；历史 DAG 仍有 32 项 `empty_expected_output` 需要人工复核；关系化存储 cutover 尚未覆盖所有域。这个分数不表示 Planner 一定比竞品更聪明，只表示图执行协议和恢复证据更完整。

## 6. Context、Compaction 与输出治理

### My Mate

当前有两层：ContextEngine 负责 segment 优先级、history floor、required system segment、lease；Provider loop 负责轮内压力、工具结果缩减、rolling summary、Context Snapshot 和分页回读。新的 Action-backed snapshot 补上了原先的“有原始数据但模型拿不到”的缺口。

仍有三个需要诚实标出的边界：

1. Context Snapshot 的完整分页回读解决了信息可获得性，不代表 Provider 每次都会主动调用 reader；prompt 只能指导模型回读。
2. 工具结果和 summary 仍受上下文预算、模型遵循度和 provider 行为影响；不能宣称无损上下文。
3. `listRecentConversationActions` 在内部快照较多时会回退完整过滤列表，正确性优先，但长历史成本需要后续下推存储过滤。

### Codex

Codex 的公开 App Server 语义包含 compact、持久 Thread 和状态通知；它的优势是用户和客户端能感知 turn 状态。公开文档没有给出与 My Mate Action digest reader 等价的实现细节，因此不能声称它拥有或缺少同一机制。

### Hermes

Hermes 的 context compressor 具有工具结果剪枝、首尾保护、摘要、失败和超时分支；Memory 和 session search 还提供历史检索。固定源码可见实现，但本轮没有跑长输出质量 benchmark。

### DeepSeek Harness

DSH 的 compaction 和 spill 是最值得借鉴的结构：超大工具结果持久化，inline 只留有界预览和 locator，且可用不同 Service Definition 替换策略。它对输出治理的模块边界优于 My Mate；My Mate 的 Action 授权和 Session/Workspace 隔离则更贴合当前产品。

### 评分

My Mate 3.9、Codex 4.1、Hermes 4.3、DSH 4.4。My Mate 已从本轮前的真实缺口恢复到“可验证可回读”，但还没有 DSH 那种独立 spill 能力和大规模质量统计。

## 7. Memory：机制完整不等于召回质量已证明

My Mate 的 Memory 代码覆盖 Memory store、tier、sharing、encryption、embedding provider、auto recall、background review、retrieval index、lifecycle、intelligence 和 evaluation。它有范围隔离、user/workspace/agent scope、过期、版本、更新、中文查询和记忆维护路径。

本轮质量 evaluator 已调用生产 `searchMemoryRetrieval`，不是纯 mock；但当前标注语料仍然很小，不能证明：

- 语义改写、同义表达和近似干扰下的 recall/precision。
- 否定事实、冲突事实、事实过期和长期污染。
- 多轮任务中记忆是否真正减少重复工作。
- 生产规模下的延迟、索引更新一致性和 embedding provider 故障恢复。

Hermes 的 Memory.md、USER.md、memory tool、session search 和可替换 provider 在“简单可理解的个人 Memory”上更有优势。它不自动证明召回质量，也不具备 My Mate 当前的多租户 scope/版本治理深度。

Codex 本轮没有确认一个可比的长期语义 Memory 闭环，因此记为 U/D，而不是判定不存在。DeepSeek Harness 的 session persistence 不等同长期语义 Memory，故同样不把 session 持久化直接加成 Memory 分。

### Memory 下一步门禁

固定 500–2,000 条脱敏标注语料，至少加入 query rewrite、近似干扰、冲突/否定、过期、跨用户泄漏、版本更新和延迟分位数；将 recall@k、precision@k、scope violation、stale hit rate、p95 latency 绑定到发布证据。

## 8. Skill、Plugin、MCP 与扩展生态

### My Mate

My Mate 有 Skill catalog/manifest、package digest/signature、Skill host/load、Hermes compatibility、Plugin package host、MCP tools、capability registry、approval 和运行时 Docker contract。Skill/Artifact/Command 的入口都能表达 network、workspace access、resource limits 和工具授权；本轮 Artifact/Skill 取消链路已接入共享 Docker lifecycle。

它的主要问题不是“没有插件”，而是生态成熟度和入口一致性仍低于主流产品：

- Control Plane plugin 与 Runtime Worker package 的生命周期、升级、回滚和异常证据仍较复杂。
- Skill catalog 存储重构和兼容层退出尚未完全完成。
- 第三方扩展数量、版本兼容矩阵和恶意扩展长跑证据不足。

### Codex

Codex 官方 Skills/Plugins/MCP 文档强调可发现、可加载的技能和扩展组合，并把审批与 sandbox 权限分开。它的优势是产品交互和安装心智模型更成熟；My Mate 的优势是把 capability grant、版本 digest、workspace scope 和 Action 审计写入控制面。

### Hermes

Hermes 通过 Skill 学习、Plugin hooks、memory/context provider 和多入口 AIAgent 扩展。它的 Python 生态灵活，但安全性取决于实际执行后端和配置；不能用插件数量代替隔离证据。

### DeepSeek Harness

DSH 的 Service Definition/Package、skill catalog/load、MCP、capability service 和 package boundary 更适合可替换模块。My Mate 应学习其“能力由服务契约组合”的方式，而不是继续把所有扩展分支加入 `app.ts`。

## 9. 执行隔离、网络和权限

My Mate 当前真实可验证的边界是 Docker contract：readonly root、cap drop、no-new-privileges、资源限制、workspace bind、network none/public/firewall 语义、唯一命名容器、create/start/inspect/logs/rm force 生命周期。真实 smoke 证明 Skill timeout/abort、Artifact normal/abort 的容器在返回后无残留；清理失败会暴露为明确错误，而不是成功。

这比只在 Node 中覆盖 `fetch` 更可靠，但仍有边界：

- Docker daemon 不可用时无法保证容器状态，系统应失败而不是虚报。
- `control-plane-in-process` 仍是一个高权限路径；不要把路径作用域等同于 OS 隔离。
- Skill、Command、Artifact、Runtime Worker 的网络模式和宿主运行环境需要持续保持同一份权限契约语义。
- Windows Docker Desktop 重启、Norton/临时 socket 防护和安装升级尚未形成长期耐久证据。

Codex 的 sandbox/approval/permissions 模型在产品级权限分层上最成熟，且有 read-only、workspace-write、danger-full-access 和命名权限档。DeepSeek Harness 的 sandbox-local/fs-sandbox 在 Linux、macOS、Windows 上有平台 profile；Windows 主要约束写入，不能扩大描述成读、网络和进程全面隔离。Hermes 的安全能力有 approval、文件防护和多种 backend，但执行后端差异使统一强度低于 Codex/DSH。

My Mate 给 3.9 而不是 4.5 的原因是：Docker 生命周期已修，但跨平台宿主级强制和长期重启证据仍不齐；对受信任的内部代码运行已经足够，对不受信任多租户代码还不能只靠当前分数宣称完全安全。

## 10. Artifact、文件交付和桌面体验

这是 My Mate 最明确的产品优势。当前链路覆盖：模型结构化内容、Skill/Artifact Worker、格式校验、真实 bytes、sha256、preview、download URL、Task artifact、Workspace diff、原生保存确认和桌面状态。质量 evaluator 现在要求真实文件、hash、size、受授权路径、必需/禁止文本，并拒绝失败结果、未完成节点、缺失 hash、缺失文件和 junction 越界。

Codex CLI 的核心体验是编码工作区和终端工具，不能因没有 My Mate 的桌面 Artifact 卡片而判其 Harness 低级；它们产品目标不同。Hermes 和 DSH 也有文件/附件能力，但本次证据没有显示与 My Mate 相同的“生成—预览—差异—保存—恢复”闭环。

需要继续补的不是更多文件格式，而是：安装器升级/回滚、历史 Artifact 恢复、DOCX/XLSX/PDF 的真实内容语义检查、渲染质量和权限失败的桌面正向 E2E。

## 11. 评测、可观测性和发布健康度

My Mate 已有 deterministic evaluator、Memory funnel、Planner quality evaluator、DAG evidence、Prometheus metrics、release binding、source manifest 和真实 Docker evidence。Control Plane 全量 226 个测试文件通过，Provider loop 55/55，质量/容器 focused 24/24，Docker smoke 5/5。

这些证据证明“指定场景下实现正确”，不证明“任意用户任务都成功”。当前最重要的证据缺口是：

- 真实 Provider 长输出、多次压缩、工具结果大型 spill 和模型遵循 reader 指引。
- Planner 对开放式目标的任务拆解合理性，而不是只对显式规则任务通过。
- 最终汇总的事实引用正确性，而不是字符串恰好出现。
- Memory 生产语料和延迟。
- Electron 安装器升级/回滚、Docker Desktop 重启耐久、第三方 Skill 长跑。

DSH 的包边界本身降低了模块化风险；Codex 的产品验证面更广，但内部 benchmark 和实现不可完全见；Hermes 的开放源码便于复核，但其长跑质量需要与实际 provider/config 绑定。

## 12. 架构评分之外的工程判断

### 12.1 My Mate 的结构问题

核心文件规模仍然很大：`app.ts` 约 25,725 行、`conversation-provider.ts` 约 5,385 行、`agent-dag-runner.ts` 约 5,569 行、Studio `app.js` 约 27,416 行。质量门禁已阻止继续膨胀，但“零增长”不等于边界正确。最值得拆的是：

1. Provider transport / loop policy / compaction / wire projection。
2. DAG scheduler / recovery / lease / result binding。
3. Artifact orchestration / desktop projection / file preview。
4. UI state source / websocket event projection / task attention。

拆分标准应是减少跨模块状态解释，不是按文件大小机械切片。

### 12.2 存储迁移

Conversation relational primary 已较完整，但 workflow、DAG、Memory 和 plugin 仍有兼容/双写边界。历史 DAG 修复需要版本、lease、预算和审计；不能为了“退出兼容层”直接删除旧读路径。应先完成观察期、备份恢复和真实历史样本迁移。

### 12.3 许可证和可复现发布

此前候选已有源树、lockfile、安装包、证据哈希绑定，但本轮没有重新构建 Electron 安装包。未来应把固定 Docker image digest、npm lock、系统包清单、构建环境、签名、升级/回滚结果一起纳入 release manifest，并做第二次独立构建差异报告。

## 13. 建议的追平顺序

| 优先级 | 目标 | 最小落地验收 |
|---|---|---|
| P0 | 真实 Provider 长任务门禁 | DeepSeek/其它真实 Provider 至少 3 个长任务；每个包含两次压缩、工具结果回读、取消/恢复；记录约束 recall、locator recall、最终交付状态 |
| P0 | Planner/汇总语义评测 | 20–50 个固定任务，独立 reference answer；检查任务覆盖、依赖正确、最终引用归因和交付文件内容，不仅是字符串包含 |
| P1 | Memory 生产质量 | 500–2,000 条标注语料，recall@k/precision@k/scope/stale/p95；覆盖冲突、否定、中文和改写 |
| P1 | Context/Output 模块化 | 把 Action-backed reader 抽成明确 Context Store/Spill 接口；将内部快照过滤下推到 relational/file query，避免长历史 fallback 全量读取 |
| P1 | 入口权限收敛 | 生成 Worker、Command、Skill、Artifact 的权限矩阵和真实 platform matrix；所有入口用相同取消、deadline、cleanup 和错误契约 |
| P1 | Electron 生产验收 | 安装器安装、升级、回滚、签名校验、Docker Desktop 重启、Norton/临时 socket 场景、Provider 配置迁移 |
| P2 | 大模块拆分 | 每次迁移一个责任边界，保持 app.ts/provider 不增长，增加行为级回归，不做纯目录重命名 |
| P2 | 兼容层退出 | 30 天零读取 telemetry、备份恢复演练、历史 DAG 迁移复核后再删旧路径 |

## 14. 给 Claude 的复核问题

请独立回答以下问题，并把每个答案绑定到代码、测试或外部版本：

1. My Mate 的 Agent loop 是否存在两个语义不一致的实现？generate/stream 的状态、取消、压缩和 completion contract 是否等价？
2. Context Snapshot Action 是否真能找回初始被 ContextEngine 裁剪掉的用户原文？digest 是否总由服务端重算？跨 Session 能否读取？
3. 容器是否在 timeout/abort 后已经启动的情况下必然清理？cleanup signal 是否独立？cleanup 失败是否会被错误映射成成功？
4. Planner quality evaluator 是否真的调用生产 Planner，并且对遗漏任务、错误依赖、串行化和能力不足失败？
5. 最终汇总是否引用了正确的上游结果，而不是只在某个上游 JSON 中出现关键词？
6. Artifact evaluator 是否校验真实 bytes、sha256、size、授权路径、失败结果和节点完成状态？
7. My Mate 的 Memory 评测是否足以证明生产语义召回和延迟？如果不足，最小数据集和指标是什么？
8. Codex、Hermes、DeepSeek Harness 的分数是否因证据来源差异需要区间而不是单点？
9. 哪些能力是 My Mate 的真实差异化优势，哪些只是模块数量或命名造成的错觉？
10. 在多租户不受信任代码场景下，当前 Docker 和 in-process 路径是否足够？如果不够，阻塞条件是什么？

## 15. 来源和可复核锚点

### Codex 官方文档

- [App Server](https://developers.openai.com/codex/app-server)（当前重定向到 `https://learn.chatgpt.com/docs/app-server`）：Thread/Turn/Item、恢复、转向、打断、压缩和事件语义。
- [Sandboxing](https://developers.openai.com/codex/security)（当前重定向到 `https://learn.chatgpt.com/docs/security`）：sandbox、审批和平台安全边界。
- [Skills / Plugins](https://developers.openai.com/codex/skills)（当前重定向到 `https://learn.chatgpt.com/docs/build-skills`）：Skills、Plugins、MCP 的组合方式。
- [Codex Open Source](https://github.com/openai/codex)：Codex CLI 的公开源码入口；本报告没有把未审源码细节写成已验证事实。

### Hermes

- [Architecture](https://hermes-agent.nousresearch.com/docs/developer-guide/architecture)
- [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)
- [Security](https://hermes-agent.nousresearch.com/docs/user-guide/security)
- [固定 loop 源码](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/agent/conversation_loop.py)
- [固定 context compressor](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/agent/context_compressor.py)
- [固定 delegation](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/tools/delegate_tool.py)
- [固定 memory tool](https://github.com/NousResearch/hermes-agent/blob/836b5f8253d27fee79b4f833bc43624f06a890b3/tools/memory_tool.py)

### DeepSeek Harness

- [固定 agent loop](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/core/agent-loop/src/agent.ts)
- [固定 compaction](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/compaction/compaction-basic/src/index.ts)
- [固定 spill policy](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/spill/spill-policy/src/index.ts)
- [固定 sandbox profiles](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/sandbox/sandbox-local/src/profiles.ts)
- [固定 continuation](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/subagent/subagent/src/continuation.ts)
- [固定 session persistence](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/session/session-persistence/src/coordinator.ts)
- [固定 workflow runtime](https://github.com/deepseek-ai/deepseek-harness/blob/47f943859bef60e4160492346772ded9b24f765a/packages/workflow/workflow-worker-thread/src/runtime.ts)

### My Mate 本地证据

- [`docs/137-harness-rereview-scorecard-2026-09-22.md`](./137-harness-rereview-scorecard-2026-09-22.md)：修复前复盘和取证边界。
- [`docs/138-harness-priority-fixes-2026-09-22.md`](./138-harness-priority-fixes-2026-09-22.md)：本轮三项修复与验收。
- [`output/harness-rereview-20260922/fixes-verification.json`](../output/harness-rereview-20260922/fixes-verification.json)：226 文件全量、55 项 Provider、24 项 focused、5 项 Docker smoke。
- [`output/harness-rereview-20260922/docker-container-lifecycle-smoke.json`](../output/harness-rereview-20260922/docker-container-lifecycle-smoke.json)：真实容器 timeout/abort/normal evidence。
- [`services/control-plane/src/conversation-provider.ts`](../services/control-plane/src/conversation-provider.ts)、[`services/control-plane/src/docker-container-lifecycle.ts`](../services/control-plane/src/docker-container-lifecycle.ts)、[`services/control-plane/src/evaluation/harness-quality-evaluator.ts`](../services/control-plane/src/evaluation/harness-quality-evaluator.ts)、[`services/control-plane/src/evaluation/planner-quality-evaluator.ts`](../services/control-plane/src/evaluation/planner-quality-evaluator.ts)。

