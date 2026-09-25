# Claude 两份优化建议复核

日期：2026-09-18。范围：用户提供的架构交接文档与 Studio/Desktop UI·UX 审计；对照当前工作区源码、既有测试证据和实际验收截图，由主代理与两个独立审阅代理交叉核对。本轮没有修改产品代码、启动应用或重跑全量测试。

结论：两份文档指出了真实的产品和工程风险，尤其是交付基线不稳定、执行信息难以理解、重复操作以及窄屏可用性。但架构文档混合了旧结论、静态登记表和当前实现；UI 文档混合了旧版本截图、测试输入和真实产品缺口。建议修订后形成待办，不能逐条直接施工。

## 1. 架构建议：保留风险，校正起点

| 文档说法 | 当前证据与判断 | 应落地的工作 |
| --- | --- | --- |
| 默认 file-json | 不准确。[storage-backend.ts](C:/project/my-mate/services/control-plane/src/storage-backend.ts:1385) 对新安装默认选 SQLite；已有 SQLite 也优先使用。旧 JSON、迁移失败及显式回滚另有策略。SQLite 后端与各业务域 relational-primary 是两个不同层次。 | 按新安装、旧数据升级、已切 primary 三种部署场景验收，避免混为一个“默认状态”。 |
| canonical DAG 没有容器可选，硬化只服务退役路径 | 不准确。[app.ts](C:/project/my-mate/services/control-plane/src/app.ts:10870) 已接入 Worker turn dispatcher；[Worker turn](C:/project/my-mate/services/control-plane/src/runtime-worker-conversation-turn.ts:729) 创建 docker-worker Job。[config.ts](C:/project/my-mate/services/control-plane/src/config.ts:318) 默认仍为 in-process。旧 Run 创建入口冻结不等于 Worker 基础设施退役。 | 补能力对齐和启用验收。当前 `desktop_capability`、`dependency_result_reader` 为 false，不能直接全局切默认，更不需要重建第三套调度器。 |
| 121 个根全 mirror，等于两个真相源 | 推导不成立。[登记表](C:/project/my-mate/services/control-plane/src/storage-persistence-inventory.ts:36) 描述兼容副本分类，并非运行时数据库迁移状态。[getAgentDag](C:/project/my-mate/services/control-plane/src/agent-orchestration-store.ts:503) 已优先读 primary，primary 返回空记录也不回落旧 JSON。 | 继续收尾双写退出；先核对每个部署实际 cutover 状态，不能把已实现的 primary 迁移从头再做。 |
| relational_only / compatibility_removed 不可达 | 风险方向成立，但应准确表述：[phase 类型](C:/project/my-mate/services/control-plane/src/relational-cutover.ts:35) 已包含这两项，公开 [targetPhase](C:/project/my-mate/services/control-plane/src/relational-cutover.ts:75) 仍只开放 shadow / relational_primary。现有 parity 与回滚机制可复用。 | 按领域推进停止兼容写入、观察旧读取、移除兼容层。停止双写后的回滚必须重新导出/校验数据，不能切回已过期镜像。 |
| 无 `/metrics`、零标准指标 | 已过时。[control-plane-metrics.ts](C:/project/my-mate/services/control-plane/src/control-plane-metrics.ts:149) 导出 Prometheus 文本，主应用已注册，含 HTTP 次数、延迟及内存。 | 补 DAG 队列时延、Provider 超时/重试、lease 冲突、恢复次数、存储耗时；控制标签基数。不必为了“从零接入”再建一套指标框架。 |
| 保留策略仅 1 个根，直接导致 4GB | 不成立。[Memory retention](C:/project/my-mate/services/control-plane/src/memory-operations.ts:587)、[候选清理](C:/project/my-mate/services/control-plane/src/memory-lifecycle.ts:40)、[ACK spool 清理](C:/project/my-mate/services/control-plane/src/runtime/worker-message-spool-store.ts:62) 都存在。仅凭目录总大小无法归因。 | 盘点各根的大小、增长量、引用关系与保留规则；优先清理可重建数据，保护恢复与审计证据。 |
| egress allowlist 拦不住子进程 | 成立。[egress-policy.ts](C:/project/my-mate/services/runtime-worker/src/egress-policy.ts:37) 的 fetch guard 不构成子进程网络边界。 | 对需要强限制的 Worker，验证容器网络只能经受控出口访问；覆盖 curl、直连 IP、IPv6、DNS、SDK/CLI 子进程。只设置代理变量或 DNS 白名单不足以称为强制。 |
| 4 套分类法必须合成 1 个枚举 | 不建议照做。用户路由偏好、实际执行形态、提案来源、统计分桶不是同一维度。[types.ts](C:/project/my-mate/services/control-plane/src/types.ts:4570) 已将旧 mode 标为 deprecated；[execution-effectiveness.ts](C:/project/my-mate/services/control-plane/src/execution-effectiveness.ts:35) 是观察性映射。 | 明确各维度语义、统一转换函数与版本化读写；删除重复推断。保留“用户选 Auto，系统执行 durable DAG”这种合法组合。 |
| 生态为零、Studio 无模板入口 | 过于绝对。Plugin 远程安装/分发不足，但本地发现启停已有；Skill 有安装扫描流程。[模板列表](C:/project/my-mate/apps/studio/src/app.js:23333) 和 derive/duplicate 入口已有，导入导出 UI 不完整。 | 先完善现有安装/版本/权限与模板操作闭环。远程 Skill source kind 尚未代表已支持网络下载；不要把 Plugin、Skill、模板合为一个缺失模块。 |

单进程与单机定位是部署约束，不自动等于桌面产品的架构缺陷。多租户 SaaS、全量 MCP primitive 和市场生态应由实际产品目标决定优先级。

## 2. 工程交付：这是最值得保留的警报

当前 HEAD 仍是 `363a6c6`，提交时间 2026-08-15；340 个已跟踪文件变化，`+46,992 / -17,823`。本次 `git status` 的未跟踪条目为 472，包含目录，不能称为 472 个源文件；其中还包含运行数据和生成产物。

源码体量也基本与文档吻合：Control Plane app.ts 约 2.58 万行，Studio app.js 为 1,392,117 字节，styles.css 为 412,987 字节。拆分、可追溯提交和机械门禁值得优先推进。

但“没有任何 review / 测试记录”不准确。仓库已有多份评审、定向回归日志及源码指纹。真正的缺口是：**这些结果尚未收敛到一个可提交、可打包、可复现且在目标 Windows 平台验收的同一版本**。历史定向通过不能替代当前全量通过。

另有一个文档没有指出的门禁缺口：[check-quality-gate.mjs](C:/project/my-mate/scripts/check-quality-gate.mjs:20) 默认检查工作区 `git diff`；[package.json](C:/project/my-mate/package.json:13) 的 CI 调用没有传基线。干净 checkout 中，这项增量检查可能扫描零行。需明确 PR merge-base/base/head，验证“提交里新增违规代码时 CI 真会失败”；单加文件行数上限还不够。本地也需覆盖 staged 与新增未跟踪源码。

`npm test` 未列 desktop 是字面事实，但 [desktop 的 check](C:/project/my-mate/apps/desktop/package.json:14) 已执行 `node --test`，而根 `npm run check` 包含 desktop。因此不能据此断言 CI 完全漏测 desktop。真正还需补的是 Windows 原生运行与应用操作验收。

Provider 与 Artifact 的结论也要按版本限定：已有真实 DeepSeek 历史运行证据，包含失败案例，不能说从未请求真实 Provider；但不能据此认证最新执行边界。9/18 Docker 恢复后，现有 Artifact 镜像 DOCX/XLSX 和旧 Runtime Worker 镜像的双节点集成已通过，正常重启仍未恢复稳定，最新源码镜像与全链路发布验收仍未通过。详见 [Docker 恢复记录](C:/project/my-mate/docs/reviews/2026-09-15/docker-engine-recovery-20260918.md)。

## 3. UI·UX：诊断有价值，部分修法会制造新问题

截图证据 `evidence.json` 的实际开始时间是 **2026-09-17T09:29:53Z**，并非文档所述 9/18。其 app.js 指纹与当前源码不同，CSS 指纹相同。它能证明当时的体验，不能直接证明当前新包仍然如此。

| 建议 | 复核意见与处理方式 |
| --- | --- |
| 修复 Failed / 5 of 5 succeeded 矛盾 | 截图问题真实；当前 [task-guidance-model.js](C:/project/my-mate/apps/studio/src/task-guidance-model.js:221) 已将当前 DAG 完成但待验收映射为 Verification required，header/rail/列表已有接线及回归。下一步是**新版应用复验**，尚不能仅凭源码宣告用户侧修好。 |
| 统一一个 task_status | 统一展示投影值得做，但必须保留执行、验收、交付等事实。建议全屏复用一份展示状态/原因/下一步投影，绑定当前任务与运行版本，避免旧失败记录覆盖新状态。不要删除所有领域状态换一个万能字段。 |
| 整体 Failed 时节点不能全绿 | 不采纳。已成功节点必须保留成功。明确显示“5/5 节点执行完成，结果待验证”或“交付失败”，把问题标在真实失败/等待的阶段。 |
| 隐藏裸 JSON | 按内部消息来源、kind 和已知 schema 处理，可复用 [现有 presenter](C:/project/my-mate/apps/studio/src/agent-conversation-presenter.js:162)。不能隐藏用户输入的 JSON、明确要求的 JSON 输出，或所有解析失败文本。截图中的 JSON 是测试 fixture 硬编码响应。 |
| 对话与执行事件分开 | 采纳目标，但已有折叠/合并机制。[app.js](C:/project/my-mate/apps/studio/src/app.js:21082) 已算出 activitySummary，却把可见行留成角色/模型串。应先让折叠行显示实际进展，再让 rail 承载完整节点与证据。 |
| 标题删除内部 ID，一行搞定 | 不采纳这种实现。截图的 ACCEPTANCE_PLAN_ 是 [E2E 输入首行](C:/project/my-mate/apps/studio/scripts/desktop-natural-language-dag-e2e.mjs:43)，不是已证实系统强塞 ID。先使用正常语言验收数据，必要时改善标题生成；不要按前缀删除合法用户标题。 |
| rail 去重、承载深度内容 | 采纳。rail 已有节点、Outputs、Workspace 和时间线，问题是摘要重复、深度内容二次折叠和主 CTA 重复。全局“下一步”留一个主入口，节点局部动作仍可存在。 |
| 展开示例卡 | 采纳首次使用默认可见；现在已有四张卡，不需要后端模板工程。空白本身不是缺陷，应测新用户能否快速发起任务。 |
| composer 摘要去重、chip 提高区分度 | 采纳。确保完整 workspace/model 值可通过键盘或触摸查看，不能仅依赖鼠标 hover 的 title。 |
| 窄屏导航收起 | 高优先级采纳。844px 高截图里，导航约占前 456px，输入框约到 655px 才出现。应让任务内容和发送操作优先可达；无横向溢出不等于可用。 |
| 全局禁止字母数字相邻、删路径/用量/重复 New task | 不机械采纳。组件分隔用 gap 与专门断言；型号/文件名可合法字母数字相邻。路径可辅助同名工作区辨认，项目级 New task 保留上下文价值，用量有预算意义；重点是降低默认视觉权重与优化窄屏。 |

UI 最值得继续的结构是：一个清晰的下一步、能读懂的对话及进展摘要、可展开的执行证据。无需为实现这一点再次整体更换视觉风格或前端框架。

## 4. 竞品结论需要降级

“grep 没命中”不能证明 Codex/Hermes 没有某种能力，也不能证明 My Mate 是唯一具备该组合的产品。Hermes 快照时间、依赖/生成文件是否计入、行为测试范围都影响结论；这份表还没有覆盖用户原先关注的 DeepSeek harness。

本地 [审计链](C:/project/my-mate/services/control-plane/src/audit-store.ts:22) 有 SHA-256 完整性及拓扑检查，这是有价值的能力，但不能据此承诺抵御拥有全量存储写权限者的重写；应表述为“哈希链完整性检测”，并明确威胁边界。不要据此建立未经验证的竞品优势评分。

## 5. 推荐执行顺序与验收标准

| 顺序 | 工作包 | 验收标准 |
| --- | --- | --- |
| 1 | 固定交付基线，修正增量 CI 检查范围 | 功能变更分批可追溯，运行数据/凭据/生成物不混入提交；PR 中新增违规代码能让 gate 失败；目标 Windows 的检查、包与证据指向同一版本。 |
| 2 | 新包复验任务状态与基本操作 | 覆盖运行、待用户、失败、取消、已执行待验收、交付失败、真正完成，以及旧失败后继续；列表/header/主区/rail 语义一致，节点事实不被篡改。 |
| 3 | 会话可读性、唯一主 CTA、窄屏主操作 | 使用正常任务文本与真实结构化结果验收；默认可见的事件能说明做了什么；关键操作不重复争夺焦点；窄屏和高缩放能直接到达输入与发送。随后做示例卡、摘要与路径细节。 |
| 4 | 现有 Worker 边界补齐及受控启用 | 能力矩阵明确；缺能力 fail-closed；真实目标 Provider 下验证依赖读取、恢复、取消与完成条件；需要网络限制的子进程也无法绕过出口策略。通过后再按任务范围启用。 |
| 5 | 按领域退出兼容双写 | 复用既有 backfill/parity/primary；移除镜像仍可重启读回；并发/备份恢复通过；停止双写后的回滚使用最新数据重建兼容表示。 |
| 6 | 拆分与业务指标随功能维护持续推进 | 已拆模块不回流，新增路由放 routes，单体有增量预算；新增关键业务指标能在一次失败/恢复场景中观测，不把导出端点存在当成运行接入完成。 |

Plugin 市场、完整 MCP primitive、多租户水平扩展属于后续产品范围决策。当前优先把已实现能力交付为稳定、可理解、可复验的桌面体验。
