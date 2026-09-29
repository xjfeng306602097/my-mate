# Agent / Provider 解耦与异构模型 DAG 落地方案

日期：2026-09-29  
状态：P1/P2 最小闭环已落地；P3/P4、真实外部 Provider 和发布安装包验收仍未完成。  
研究基线：`codex/web-evidence-protocol-20260927`，HEAD `ce6ea6889d0f0b03e5e19bb3cd61492cec8007b8`，另有未提交改动。  
范围：用户指定模型 → 查询本 Workspace 可用部署 → 选择角色与能力 → 编译节点绑定 → 执行、恢复、展示。

## 实施状态补充（2026-09-29）

本轮已完成 P1/P2 的最小可用闭环：

- 新增 `ModelRequirement`、`ResolvedModelRoute` 和 Provider/model 候选检索；检索只读、按 Workspace 过滤、逐模型验证，不返回密钥。
- 统一解析逻辑贯穿 readiness、Proposal、HTTP bind、能力派生、编译和 Provider 回合；exact 模型禁止静默回退。
- 同一逻辑 Agent/version 可以在同一 DAG 的不同节点使用不同 Provider/model；确认后每个节点保存独立不可变 route/binding snapshot。
- 能力收窄时，显式空工具集不会误继承 Agent 全部工具；插件工具和 Skill 依赖的工具仍会触发工具续接能力校验。
- Studio Review plan 优先展示 `resolved_route`，旧 Proposal 仍回退到旧 provider/model 字段。

定向证据：

- Control Plane 路由、快照、Proposal、能力和 Provider loop 定向测试 38/38 通过；Studio 全量测试 566/566 通过。
- 真实 Source Electron 隔离 profile + 本地 deterministic Provider：
  `output/desktop-model-routing-e2e/2026-09-29T03-57-21-524Z/evidence.json`
  - 主 Agent 通过桌面任务实际调用 `agent_list`、`provider_model_search`、`dag_propose`；
  - 同一个 `model-routing-reusable-worker` Agent ID 在两个兄弟节点分别路由至 `model-routing-deepseek/deepseek-flash` 与 `model-routing-terra/gpt-5.6-terra`；
  - Review 页面在确认前显示两个节点的实际模型标签；两节点 completed，页面刷新后仍为 Completed，未出现运行中 spinner 或未决 gate。

该 Electron 证据使用本地确定性 Provider 夹具，不能替代真实外部 Provider 验收；模型名仅是夹具标签。

全量 Control Plane runner 已执行，但当前工作树仍有 6 个既有编排/文件交付测试文件失败（`app.test.ts`、`conversation-dag-transition.test.ts`、`conversation-file-deliverable.test.ts`、`dag-handoff-u27.test.ts`、`dag-handoff-u28.test.ts`、`conversation-coding-workspace.test.ts`）。这些失败未被本轮模型路由代码宣称修复，完整日志保存在 `tmp/control-plane-full-20260929.log`；因此本轮退出门槛是定向路由回归和隔离 Electron 验收通过，不能把 Control Plane 全量视为绿灯。

## 1. 需要先纠正的现状判断

1. 现有 Agent 并非一律强绑定模型。`AgentVersion.model_policy` 已有 `inherit / preferred / pinned`。近期新增的 `agent_provision` 才强制创建 pinned 任务 Agent。应修正该入口及编译链，不必另建整套 Agent 系统。
2. 已有模型发现雏形：`agent_list` 的 `provider_choices` 返回当前 Workspace 内有凭据、逐模型 verified 的选项。缺少按名称/能力检索、失败原因和统一路由选择；不是完全没有模型目录。
3. `agent-capability-resolver` 检查符合模型要求的 deployment，但 `selected_bindings` 只保存 Agent ID/version。`compileDagProposalToAgentDag` 对非 pinned Agent 使用主会话 route，并校验其必须匹配主会话。因而“目录里能找到模型”尚不等于“节点实际使用该模型”。
4. `ModelDeploymentRecord.supports_tools` 当前由 `max_tool_rounds > 0` 推导，`supports_streaming` 固定为 true；不能将这些字段直接视为模型实测能力。逐模型验证中已经有 generation、tool_definitions、tool_continuation，可复用。
5. 最近的异构模型证据来自真实 Electron + 本地 deterministic Provider，不是真实外部模型调用。其 scope 明确为 `no user profile or external Provider calls`。模型名称是夹具标签。
6. 最新隔离 Electron E2E 已覆盖该终态：DAG 为 completed，UI `running=false`，刷新后标题为 Completed 且不含 `Needs your decision`。因此本轮已证明持久化终态投影一致；仍需在真实外部 Provider 和安装包环境复验。

代码依据：

- [类型与快照](../services/control-plane/src/types.ts)：AgentVersionRecord、ModelDeploymentRecord、AgentBindingSnapshot。
- [工具入口](../services/control-plane/src/conversation-tools.ts)：agent_list、agent_capabilities、agent_provision、dag_propose。
- [Agent 与绑定](../services/control-plane/src/agent-runtime-store.ts)：evaluateAgentVersionReadiness、createAgentBindingSnapshot、deploymentFromConnection。
- [能力候选](../services/control-plane/src/agent-capability-resolver.ts)：candidateFor、selected_bindings。
- [Proposal 需求](../services/control-plane/src/dag-proposal-store.ts)：buildProposalAgentRequirements。
- [编译器](../services/control-plane/src/orchestration-protocol.ts)：compileDagProposalToAgentDag。
- [能力授权与版本锁定](../services/control-plane/src/delegation-capabilities.ts)。
- [Provider 存储](../services/control-plane/src/provider-connection-store.ts)与[真实探测](../services/control-plane/src/diagnostics/provider-probe.ts)。
- [桌面测试脚本](../apps/studio/scripts/desktop-agent-provision-e2e.mjs)与[2026-09-28 证据](../output/desktop-agent-provision-e2e/2026-09-28T17-04-20-102Z/evidence.json)。

## 2. 目标契约：角色可复用，执行绑定具体模型

```text
用户：用 Terra 和 DeepSeek 各做一个调研节点
  → provider_model_search：找到当前授权范围内的候选部署
  → agent_list / agent_capabilities：复用角色，选择允许的能力
  → 必要时 agent_provision：创建任务范围的逻辑角色
  → dag_propose：节点声明 agent + model_requirement + 能力子集
  → 公共 resolver：联合验证同一个 Agent、deployment、能力集合
  → Review plan：展示每个节点的角色、模型、连接及缺口
  → 确认：重验并持久化不可变 binding_snapshot，再允许调度
  → AgentRun：执行、重试、恢复始终引用相应快照
```

同一个 `researcher@3` 可运行两个节点：一个使用模型 A，另一个使用模型 B。节点拥有独立 Session、上下文、取消信号、预算和结果；不能因为复用 Agent ID 而共享会话状态。Memory 是否共享遵循既有显式 scope，不随 Provider 自动变化。

概念分层不等于新增四套存储：

| 概念 | 复用对象 | 本次变化 |
| --- | --- | --- |
| 角色与能力 | AgentDefinition / AgentVersion | 保留提示、职责、Tool、Skill、Memory、权限等；模型只作为可选默认策略 |
| 模型供给 | ProviderConnection / ModelDeployment | 复用目录和逐模型验证，提供统一可查询投影 |
| 本次需求 | AgentRequirement、DAG 节点/assignment | 增加有类型的 model_requirement，贯穿 Proposal 到编译 |
| 实际执行 | AgentBindingSnapshot / AgentRun | 固定最终连接、模型、能力版本以及解析依据 |

首版不新建 CapabilityProfile 数据库，不引入第三份模型目录，不做自动学习的成本/质量打分器。先实现精确模型和现有继承策略，未来有真实数据后再做自动成本路由。

## 3. 最小接口与数据契约

以下是拟议字段，实施时统一进入已有类型/schema；不是当前已经支持的 API。

### 3.1 model_requirement

```json
{
  "mode": "exact",
  "model": "gpt-5.6-terra",
  "provider_connection_id": null,
  "required_capabilities": ["generation", "tool_definitions", "tool_continuation"],
  "minimum_context_window": null,
  "minimum_output_tokens": null,
  "fallback": "forbid"
}
```

- `mode` 首版只支持 `exact / inherit / preferred`；exact 必须有 model，preferred 可有首选模型，inherit 使用任务默认值。
- 连接 ID 可选。用户只需给模型名称；连接由服务端从授权候选中解析。
- tools 非空时，编译器必须补入工具调用/继续调用要求，不能完全信任模型提交的 requirements。
- context/output 限制采用同一个 deployment 的证据；unknown 不是满足要求。上下文预算还需计入提示、工具 schema、依赖结果及输出预留。
- 用户明确指定模型，默认 exact + forbid。只把“快一点”“便宜一点”当偏好，不能自行将其转成模型能力事实。
- 模型名称示例仅来自当前需求/夹具，不表示任何外部 Provider 确实提供这些模型。

### 3.2 provider_model_search：一个新增的只读工具

输入：query、匹配方式、必需能力、上下文条件及有界分页。Workspace、调用者身份和可用连接权限从执行上下文取得，不能由工具参数任意切换。

输出至少包含：

- connection_id、deployment_id、服务商名称、原始 model ID；不返回密钥或含凭据的环境信息。
- 匹配来源：exact / explicit_alias / suggestion。
- declared/observed 的目录来源；verification status、tested_at、所验证配置 revision。
- generation/tool_definitions/tool_continuation 的逐项结果，以及 context/output 限制的来源。
- credential_configured、配置状态、临时健康状态分别表达；不要合成一个丢信息的 verified 枚举。
- eligible 和 reasons，例如 model_not_found、unverified、credential_missing、capability_unknown、disabled、provider_degraded。

约束：

1. 首版查询现有本地目录，搜索本身不扫描远端、不修改 Provider 配置、不自动调用付费探测。
2. 配置同步/验证沿用已有 Provider 设置与探测路径；远端未提供完整模型目录也不能被解释为确定“不支持”。人工声明与实际探测结果需保留来源。
3. 请求模型使用原始 provider model ID。只在搜索层支持有审计来源的明确别名；模糊匹配仅供建议，不自动将 `gpt5.6 terra` 绑定到猜测的模型。
4. 同名模型出现在多个连接时，先套用授权、用户指定连接和既有任务默认连接；仍有多个候选且无明确连接优先级时返回歧义。不能依赖数组第一项或模糊名称匹配决定。
5. 连接可见不等于可调用。按当前权限制度校验允许的连接；没有更细粒度授权时，必须明确沿用 Workspace 授权边界，不声称已有不存在的策略。

### 3.3 resolveAgentRoute：一个共享的内部解析函数

先实现为共享函数，供 readiness、Proposal、bind、compiler 和派生入口复用。首版不要求模型每次额外调用 `agent_route_resolve`；可通过 dag_propose 的诊断返回解析结果。以后确有交互需要，再暴露为只读工具。

输入：Agent version、模型需求、任务默认 route、有效能力集合、授权上下文。

输出：`resolved / blocked / ambiguous`，含候选拒绝原因；resolved 时含选定 connection/model/deployment、配置 revision、验证依据、需求摘要和能力摘要。

必须遵守：

- 用户明确的模型/连接、工作区规则、旧 Agent pin 都是硬约束，冲突时返回 gap；不存在“高优先级直接绕过权限”的分支。
- 只有无显式要求时才应用默认 route。旧数据按旧语义读取，新版本的继承/首选顺序必须写入 schema 契约并测试。
- 不能让一个候选满足工具能力、另一个候选满足上下文，然后拼成一个虚构的可执行结果。
- Agent 的定义有效性与本次 route 的可执行性分别返回；Provider 暂时不可用不等于逻辑 Agent 不存在。
- 搜索结果不是授权凭证。编译/启动都要重验可用性；重验禁止静默换模型。

## 4. Agent 创建与能力分配规则

顺序固定为：复用 Agent → 生成节点能力子集 → 确有新角色/职责/提示或契约需求时创建任务 Agent。

- 仅更换模型，或仅收窄工具，不新增 AgentDefinition；使用现有 version + 节点快照。
- 没有合适角色才创建任务 Agent。新任务 Agent 默认逻辑上 inherit，模型需求属于任务/节点；对旧 agent_provision 参数保留适配器。
- 创建逻辑 Agent 可以先于可用 route；但 Provider 缺失时必须表现为不可执行，不能排成永远 waiting 的假任务。常规流程先搜索，避免无效创建。
- 未确认的 proposal 不启动模型执行；遵守已有用户确认与自治策略。
- 沿用任务隔离、幂等 key 和创建预算，重复重试不生成一串同名 Agent。任务 Agent 默认不污染全局目录，升级成长期模板由用户显式操作。
- 能力有效集合受父级可委派权限、Agent 上限、任务授权、节点请求和平台策略共同约束。deny 优先；空集合永远不代表全量授权。
- Tool 是具体操作；Skill 是操作说明及依赖；Plugin 是能力供应包。选中 Skill/Plugin 不自动授予它所引用的全部工具或文件/网络权限。
- 复用已有 Skill version/package digest、Plugin version/source digest、capability_selection；重启验证这些版本仍可用。
- 解析 route 不得从主 Agent 继承密钥，也不得将 Provider 凭据放入子 Agent 工具执行环境；凭据继续在调用 Provider 时即时读取。

## 5. 编译、重启和重试边界

### 5.1 Proposal 到实际请求必须是一条链

`model_requirement → resolved_route → binding_snapshot → AgentRun → Provider request`。

`selected_bindings` 必须携带选定 route 或其正式引用，不再只返回 agent_id/version；compiler 应消费相同解析逻辑。带 capabilities 的委派分支也必须使用该 route，不能另走 template/session 默认路由。

确认时重验，先保证整图绑定与可执行记录持久化，再调度任何节点。不能半图已派发、另一半才发现模型不可用。复用现有编译/持久化事务边界；跨存储步骤需有可恢复的编译状态和幂等保护。

模型/连接/有效权限相对用户看到的方案发生实质变化时，产生明确的修订或 gap，不静默确认另一版方案。仅刷新健康信息不应无意义地改写绑定摘要。

### 5.2 快照及失效

快照继续保留逻辑 Agent/version、connection/deployment/model、权限与能力 digest；补充 requirement digest、解析依据及必要的语义版本。避免复制凭据和整张候选目录。

当前 connection_revision 的生成包含 updated_at；实施时区分影响请求的配置 revision 与探测时间/显示名称等元信息，避免一次探测导致运行中的全部节点误判漂移。凭据变化保留安全审计，并按实际撤销/可用性重验，不保存密钥历史。

重启默认使用原 binding，检查原模型/连接仍授权可用以及所需能力版本。模型下线、权限撤销或 Skill digest 不符时，返回持久化 blocked 原因及恢复动作，不重新挑第一条连接。

快照可证明请求路由及版本来源，不能保证上游服务的可变模型别名永远对应相同权重；Provider 有不可变模型版本时记录，没有时明确证据限制。

### 5.3 重试与 fallback

- 同一路由的瞬时重试沿用既有有界 retry/退避，不改变 model_requirement。
- 首版 exact 默认禁止切换模型；暂不实现新的跨模型自动 fallback 策略引擎。已有兼容策略仍需测试。
- 后续允许切换时，必须有预先授权候选、明确的 route-change 记录和新 attempt/binding；原失败证据不可覆盖。
- 更换路由前确认上一 attempt 已停止或完成对账；工具副作用通过已有幂等记录恢复，不能直接重放整段历史。
- 配额/并发等待表示 queued，模型或授权缺口表示 blocked；都需显示原因及恢复机制，不能伪装成正在推理。
- 父级取消先阻断重试/fallback/新派发，再级联处理已运行子任务。

## 6. 分阶段工单与退出门槛

| 阶段 | 工单 | 具体工作 | 必须达到的退出门槛 |
| --- | --- | --- | --- |
| P0 基线 | MR-00 | 记录未提交改动归属；选择独立 `codex/agent-model-routing-*` 实施分支；记录现有失败和证据范围 | 无盲目 stash/reset/整树提交；实现基线可追溯；保留旧 deterministic 证据，标明非 live |
| P1 发现与契约 | MR-01/02 | ModelRequirement、候选类型；provider_model_search；逐模型能力/验证投影 | 同 Workspace/授权过滤、别名/歧义、能力 unknown、逐模型探测和无密钥泄漏测试通过 |
| P2 统一解析与编译 | MR-03/04 | resolveAgentRoute；分离 Agent 有效性与运行可用性；将 route 贯穿需求、选取、编译、快照 | 同一 Agent/version 两个不同模型节点正确绑定；不回退到主模型；所有硬约束由同一候选满足 |
| P3 按需创建与兼容 | MR-05/06 | 放松新任务 Agent 的永久绑定；保留旧 provision/模型参数适配；覆盖直接派生和恢复入口 | 无现成 worker 时可创建；复用不增殖；能力不越权；旧 pinned Agent、旧 DAG/快照可重启；新的模型需求不被旧路径丢弃 |
| P4 桌面与验收 | MR-07/08 | Agent 设置、Provider 候选、Review plan 与运行详情；deterministic + live Electron 验收 | 用户从桌面发起、审阅和启动；可见节点模型、并行、产出及一致终态；真实调用证据与安装包绑定 |

推荐先完成 P1 + P2 的最小闭环，证明“同一角色可用两个模型”，再扩展自动创建。单独加 search 工具但编译器仍继承主模型，不算交付。

实施文件边界：

- 复用 `types.ts`、`provider-connection-store.ts`、`agent-runtime-store.ts`、`delegation-capabilities.ts`。
- 新增的查询/解析逻辑集中在小模块，拟议为 `provider-model-resolution.ts`；不要塞进大体积 app.ts/conversation-tools.ts。
- 接线覆盖 `agent-capability-resolver.ts`、`dag-proposal-store.ts`、`orchestration-protocol.ts`、`conversation-tools.ts` 及 app.ts 的工具曝光/主 Agent 提示限制。避免工具定义存在，但 DAG 规划回合无法调用。
- 相关 shared-types、OpenAPI、schema 校验和持久化 normalizer 必须同步。节点 requirements 不作为自由文本或孤立 metadata 的唯一来源。
- Studio 复用 agent-editor、agent-model-binding、proposal presentation 与现有运行详情；UI 的模型 verified 判断改为逐模型，而非只看 connection.verification。
- `delegate_task / delegate_batch`、会话 bind、调度入口等凡接收本次模型需求者都走公共 resolver；未启用新契约的旧记录通过统一适配器处理，不能全量重绑历史任务。

## 7. 拆工与统筹方式

本轮不启动实现子 Agent。进入实现后建议最多三个并行工作流，先冻结共享契约，再分别派工：

| 责任 | 工作范围 | 依赖与禁止事项 |
| --- | --- | --- |
| 统筹/集成 | 类型与 schema 契约、主入口挂载、compiler 合并、兼容审查、最终验收 | 单一负责人处理 app.ts/conversation-tools.ts/types.ts 等热点；不接受各模块自己推导另一套路由 |
| 实现 A | Provider 候选查询、逐模型能力投影、解析函数及定向测试 | P1 契约后开始；不读取或打印生产密钥，不修改用户连接 |
| 实现 B | Agent 复用/任务创建、能力约束、Proposal→快照、恢复适配及测试 | 基于统一解析输出；可以先做消费契约测试，待 A 合入后再集成 |
| 实现 C | Studio 状态与模型展示、桌面 E2E 脚本和证据检查 | 契约冻结后实现视图；完整 E2E 等 A/B 集成后运行 |

每个工单先提供能体现缺陷的回归，再实现；每批审查“搜索候选=方案候选=快照=实际请求=UI”是否一致。模型名只用于标识实际路由，不把名称当质量评分。

不要求用户先清理所有未提交内容才能设计。实施前按 hunk 识别必要依赖，显式收口到候选分支；不夹带 Claude outputs、research 数据及无关改动。每阶段单独提交，提交前后的测试证据记录代码指纹。

## 8. 验收矩阵

| 编号 | 场景 | 关键断言 |
| --- | --- | --- |
| R01 | 精确模型、明确别名、拼写相近但非同一模型 | 精确/别名可解释；模糊结果不能直接派发；原始 model ID 保留 |
| R02 | 模型存在但未验证、工具续接不支持、凭据缺失 | Proposal 返回明确缺口；不能靠连接总体 verified 或 max_tool_rounds 判通过 |
| R03 | 同名模型多连接、其他 Workspace、无授权连接 | 确定性授权选择或歧义；不泄漏不可见连接信息 |
| R04 | 同一 researcher@version，两个兄弟节点两种模型 | Agent ID/version 不变；Session、binding、实际请求不同；时间区间有真实重叠 |
| R05 | inherit/preferred/pinned + 节点显式模型 | 旧语义兼容；显式 exact 不被主会话覆盖；pin 冲突返回 gap |
| R06 | 无可用 worker，模型和能力可用 | 主 Agent 自行发现并创建任务角色；幂等重试只产生一个；不存在所需工具时不能假成功 |
| R07 | 已有 Agent，仅需收窄 Skill/Plugin/Tool | 不新增永久 Agent；权限只收窄；版本/digest 保留；零工具不扩权 |
| R08 | A 模型工具能力足够但上下文不足，B 模型反过来 | 不能拼接能力后判 ready；必须一个 deployment 满足全部要求 |
| R09 | 方案确认前连接禁用/配置改变，执行前权限撤销 | 确认或启动重验；不悄悄换模型；不部分派发损坏图 |
| R10 | 运行中关闭/重启 Control Plane、父级取消 | 原绑定恢复；对账未完成调用，避免重复副作用；已取消父任务不再启动子任务 |
| R11 | 一个模型 429/超时/下线，另一个继续 | 有界退避或明确阻塞；兄弟节点状态准确；exact 不降级；符合 DAG 依赖语义 |
| R12 | 结果汇总、来源引用、交付文件内容 | 消费两个真实节点结果；引用可核对；如果任务要文件，则文件可预览且内容符合要求 |
| R13 | UI 终态、切任务、刷新和并行会话 | 图、任务列表、消息、spinner、未决 gate 一致；结束后无虚假 Needs your decision；切会话不中止另一任务 |
| R14 | 旧 Agent/Proposal/快照 + 新数据往返 | 旧 pin 不被改写；新 requirements 不被 schema/normalizer 丢掉；能力和 route 摘要一致 |

三层证据必须分别报告：

1. 定向与集成测试：确定性验证路由和权限契约、失败/取消/恢复状态；先覆盖现有失败探针，再跑模块及全量检查。
2. 真实 Electron + deterministic Provider：桌面点击发送、Review plan 确认、看到两个节点、查看结果、等待终态。Provider 预配置若用 API，只作为测试前置，不能冒充设置页 UI 验收。
3. 真实 Electron + 当前实际配置的真实 Provider：主 Agent 自主调用发现工具，不由脚本强塞最终 DAG；不同子模型实际请求、工具续接和最终内容验证。指定模型不可用时明确 blocked，不能用 mock 换名代替。

真实验收使用可见的隔离 Desktop、独立端口和 profile；告知用户入口及测试 Task 标识，保留可复查记录。日常 Provider、Workspace、Agent 不能因测试被重建或清空。日志、截图、轨迹脱敏，不复制密钥到证据目录。

每次证据绑定：Git SHA + dirty 文件指纹、源码/安装包版本及哈希、Electron 版本、服务端口/profile、session/DAG/node/AgentRun/binding ID、请求 route、Provider 请求 ID（支持时）、状态时间线和截图。并行必须核对节点执行区间，不只看节点数量。长任务恢复同时核对工具副作用与产出幂等。

验收命令沿用现有 npm check/test、Control Plane/Studio 定向测试、OpenAPI、模块与体积检查；本方案没有运行这些代码测试，因此不新增“通过”的结论。真实 Provider 验收失败或未跑要独立记录，不能用 deterministic 成绩冲抵。

## 9. 迁移、发布与回退

- 新契约采用加法兼容；不删除旧 model_policy，也不重写历史 binding snapshot。
- 老 `agent_provision(provider_connection_id, model)` 继续按旧精确绑定语义执行；新版用逻辑角色和节点 model_requirement。输入同时给新旧字段时，必须一致，否则返回冲突。
- 新 schema/version 明确标识行为；已有 pinned 模板继续 pinned，不能为“解耦”自动放开约束。
- 首版从共享 resolver 和查询投影开始，尽量无需新增数据库表；确需存储字段时增加迁移，不修改已发布迁移。
- 部署回退先关闭新契约的创建；已创建的新 schema DAG 必须由兼容版本完成或暂停，禁止让旧程序忽略字段后错误执行。是否可直接降级由往返/恢复测试决定。
- 不将清空测试数据、重建 Provider、批量重绑旧 Agent 作为上线步骤。
- 发布必须在同一候选提交上完成代码检查、桌面测试及安装包证据绑定。旧有失败需复现并标明归属，未解决时不得宣称全量通过。

## 10. 完成定义

用户从桌面说“用当前可用的 Terra 和 DeepSeek 各跑一个调研节点，最后汇总”后：

1. 系统查询本 Workspace 已授权、逐模型验证的连接；名称错误/不可用时解释具体缺口。
2. 自动复用合适角色；缺少角色时按权限创建任务 Agent，无需用户预建按模型命名的 Agent。
3. Review plan 清楚显示角色与模型/连接的独立关系，用户可核对。
4. 确认后两个节点真实并行，使用各自绑定的模型与能力；主模型不能覆盖它们。
5. 有真实内容交付，文件任务有可预览文件；最终状态一致；中断后可按原绑定恢复。
6. 证据明确区分模拟 Provider 与真实 Provider，并绑定验收的代码/安装包版本。

只有以上闭环完成，才可称为“模型发现 + Agent 解耦 + 异构 DAG”落地。
