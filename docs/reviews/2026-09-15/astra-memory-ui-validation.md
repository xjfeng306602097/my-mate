# Astra 独立复核：Memory、Skill/Plugin 与 UI

评审日期：2026-09-15。对象为 `C:/project/my-mate` 当前未提交工作树。本轮只读产品源码、测试和已有日志，仅新增本报告；未回滚既有改动，未读取真实 Provider 密钥，未运行生产服务、外部模型、Docker 或桌面应用，也未重跑既有 Memory/UI 复现。额外使用 Node VM 对从当前源码提取的恢复函数进行纯内存重放，所有 transport/loader 均为无副作用 stub。内部认证与网络攻防不在本轮范围。

**R4、R8、R9、R10 仍适用；恢复任务入口另有已重放确认的 `requestId` 越域引用错误。Memory funnel 已补上可解释流程，但尚无足以支持“当前检索质量已改善”的实测证据。** 支持报告 `current-astra-support.md` 的 Memory 强项成立；其 Memory 7 分和审计 P1 需要采用统审修订后的 6 分、P2。Skill/Plugin 没有在本轮限定范围发现需要新增的确定性缺陷。

## 评分与证据口径

评分锚点沿用统审：4 主路径可用，6 有恢复结构和定向验证，8 跨入口及进程证据充分，10 有持续生产数据和可重复质量基准。约 ±0.5 分；不是任务成功率，也不代表安装包已包含当前工作树。

| 领域 | 评分 | 依据 |
|---|---:|---|
| Memory | **6.0/10** | scope、候选审核、版本/source、快照、召回和关系主存储均有实现；检索仍依赖镜像、缓存绕过有效期、事实与事件不原子，效果证据不足。 |
| Skill/Plugin | **7.5/10** | 包声明、版本/digest、能力注册回滚、执行边界和 Agent scope 有源码与定向覆盖；未验证真实 Docker/各 runtime 生命周期全链路。 |
| UI / 产品集成 | **5.5/10** | 任务/会话、后台更新、Memory funnel UI 已接线；实际桌面草稿回归失败与当前代码一致，完整应用验收未闭环。 |

证据分级：**A** 为本轮亲自执行的行为复现（明确标注函数/应用层范围）；**B** 为既有可读日志、复现脚本与当前源码互相印证；**C** 为当前调用链静态确认、未运行故障或并发注入。测试源码存在不等于本轮测试通过。

## 关键问题复核

### R4 · P1：后台完成会重新选择旧任务

- 位置：[app.js:13176](C:/project/my-mate/apps/studio/src/app.js:13176) 在发送 Promise 完成后直接调用 `loadSessionWorkspace(sessionId, false)`；[app.js:10328](C:/project/my-mate/apps/studio/src/app.js:10328) 的所有权保护为 opt-in；[app.js:10417](C:/project/my-mate/apps/studio/src/app.js:10417) 写回 `selectedSessionId`，随后更新 location。缓存命中路径 [app.js:10367](C:/project/my-mate/apps/studio/src/app.js:10367) 也会选择旧任务。
- 触发：A 正在执行，用户 New task 并输入 B 草稿，A 随后成功完成。该后续 refresh 未传 `requiresSelectedSession`，即使 scheduled refresh 有保护也挡不住。
- 影响：视图/URL 被带回 A；不能再依赖当前选择来保护 B。日志在 URL 断言处失败，**没有执行到下一条 composer 内容断言，所以不能声称已实测文本被删除**。
- 证据 **B**：[draft-regression.log](C:/project/my-mate/tmp/desktop-harness-acceptance/draft-regression.log) 显示 expected `null`、actual A Session；[ui-driver.mjs:90](C:/project/my-mate/tmp/desktop-harness-acceptance/ui-driver.mjs:90) 是对应断言。本轮未重新核验安装包 hash，只确认当前源代码仍有足以导致相同结果的路径。
- 测试缺口：[conversation-session-switch.test.mjs:70](C:/project/my-mate/apps/studio/test/conversation-session-switch.test.mjs:70) 只抽取 `scheduleConversationWorkspaceRefresh`，并 mock loader；[同文件:102](C:/project/my-mate/apps/studio/test/conversation-session-switch.test.mjs:102) 主要检查代码文本。两者不能覆盖发送 Promise 的完成链。
- 同类静态风险 **C**：`resumeLatestTaskInstruction` 在 [app.js:13474](C:/project/my-mate/apps/studio/src/app.js:13474) 和 [app.js:13480](C:/project/my-mate/apps/studio/src/app.js:13480) 同样无保护 refresh，[app.js:13483](C:/project/my-mate/apps/studio/src/app.js:13483) 无条件清 `state.planning`。不要只补普通发送的单一调用点。

### 新增 · P2：恢复入口 finally 必然引用不可见的 requestId

- 位置：[app.js:13449](C:/project/my-mate/apps/studio/src/app.js:13449) 在 `try` 的块作用域中声明 `const requestId`；[app.js:13484](C:/project/my-mate/apps/studio/src/app.js:13484) 在同级 `finally` 中引用它。没有顶层 `requestId` 声明；前面的 `?.` 也不会跳过 `===` 右侧标识符求值。
- 触发：存在 Session，调用 `resumeLatestTaskInstruction`，进入 finally。发送成功、发送失败、无模型的提前 return、gate 处理完成的提前 return 均受影响。
- 影响：返回 Promise 被 `ReferenceError` 拒绝，finally 最后的 render 和匹配 stream 清理被跳过；已完成的后端操作不因此回滚。不能把此异常解释为 Provider 没有完成。
- 证据 **A（函数层）**：2026-09-15 从实际 `app.js` 切出 `async function resumeLatestTaskInstruction()` 至 `maybeAutoAdvanceTask` 前，在 Node `vm.createContext` 中传入独立 state、只计数的 render、空 loader、成功/抛错的 send stub；四种路径均断言得到 `ReferenceError: requestId is not defined`，进程 exit 0 表示成功复现缺陷。结果为 success/send-failure 各 render 2 次、no-target/gate-resolved 各 1 次，四者 planning 均已被置 false。本轮没有执行真实桌面恢复操作。
- 最小修复：将 request identity 放到 try/finally 共同可见的函数作用域，并结合前述 session/request 所有权清理；给这四条实际函数路径各一个断言即可，不需要新增状态框架。

### R8 · P1（主存储切换条件）：Memory 详情与检索读取不同真相

- 位置：[memory-retrieval-index.ts:164](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:164) 的 `rawMemories` 枚举 JSON 兼容存储；[同文件:180](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:180) rebuild 和 [同文件:265](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:265) fresh visibility 均使用该 reader。[memory-store.ts:385](C:/project/my-mate/services/control-plane/src/memory-store.ts:385) 的列表、[同文件:401](C:/project/my-mate/services/control-plane/src/memory-store.ts:401) 的详情已优先读关系主存储。
- 触发：切换 relational primary 后兼容 Memory 镜像不存在、未同步或退役。当前复现具体覆盖“移除隔离 fixture 的一个镜像”，没有证明用户生产数据已丢失。
- 影响：canonical 详情仍可读，但搜索没有该记录；rebuild 无法自行补回缺失镜像对应的记录。
- 证据 **B**：[check.mjs](C:/project/my-mate/tmp/re-review-memory-current/check.mjs) 设置独立 data root，cutover 后删除 fixture 的兼容条目；[result.log](C:/project/my-mate/tmp/re-review-memory-current/result.log) 为 `canonicalRead=true, retrievalHits=0`。当前 reader 与脚本假设一致。
- 既有“relational primary 无 mirror 可读”测试证明详情、辅助记录和 funnel 可读，**不包含无镜像搜索断言**，不能反驳此问题。

### R9 · P2：结果缓存跳过当前有效性检查

- 位置：[memory-retrieval-index.ts:492](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:492) 缓存命中直接返回旧结果；`currentlyValid` 位于 [同文件:255](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:255)，仅 fresh search 经由 visibility 调用。generation 在当前进程内维护。
- 触发：缓存有效期内 Memory 自然过期；另一进程修改状态、内容或 scope 也不会推进本进程 generation。
- 影响：检索 API 可返回过期或陈旧记录。自动召回读取此结果，后续 scope 筛选不会重新读取 canonical 状态/有效期；不能把一次缓存命中当作当前有效事实的证据。
- 证据：过期为 **B**，同一 [result.log](C:/project/my-mate/tmp/re-review-memory-current/result.log) 为 `cachedHits=1, freshHits=0`；跨进程变更为 **C**，本轮未运行双进程注入。不要把静态风险写成已经发生的跨 workspace 泄露。

### R10 · P2：关系事实、版本与生命周期事件不在同一事务

- 位置：[memory-store.ts:259](C:/project/my-mate/services/control-plane/src/memory-store.ts:259) 先写 canonical，再写镜像；[primary-store.ts:166](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:166) 的事务包含 fact/version/source，**不含 lifecycle event**；调用者后续才 append，例如 [memory-store.ts:462](C:/project/my-mate/services/control-plane/src/memory-store.ts:462)。[memory-lifecycle-events.ts:50](C:/project/my-mate/services/control-plane/src/memory-lifecycle-events.ts:50) 写事件，[同文件:52](C:/project/my-mate/services/control-plane/src/memory-lifecycle-events.ts:52) 吞掉异常。
- 触发：canonical 事务成功后进程退出、兼容镜像失败，或独立事件写入失败；事件函数创建 journal 目录也早于关系事件写入。
- 影响：事实已经存在/变更，但 lifecycle ledger 缺该次事件；仅声称 ledger canonical 不足以保证事实可由事件解释或重建。已有 version/source 表仍保留部分证据，不能扩大为所有来源信息均丢失。
- 证据 **C**：事务与调用顺序静态明确；本轮未做磁盘故障、锁冲突或进程退出注入。保留 P2 比支持报告原 P1 更符合证据和影响范围。

## Memory funnel：已完成什么，尚未测到什么

1. **流程投影已实现。** [memory-background-review.ts:155](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:155) 从 review、candidate、committed IDs、context 和反馈计算阶段；[app.js:22810](C:/project/my-mate/apps/studio/src/app.js:22810) 展示 eligible/extraction/candidate/review/commit/recall/user selection。跳过原因可解释，且没有把注入直接叫作“模型成功使用”。
2. **固定语料测试测的是分类和投影。** [memory-funnel.test.ts:10](C:/project/my-mate/services/control-plane/test/memory-funnel.test.ts:10) 覆盖 durable/noise/duplicate/rejected 等样例；[同文件:57](C:/project/my-mate/services/control-plane/test/memory-funnel.test.ts:57) 手动 `freezeTurnMemoryContext` 并填入 `automaticEntries`，没有执行 query→retrieval→模型回答。[同文件:83](C:/project/my-mate/services/control-plane/test/memory-funnel.test.ts:83) 再手动写 recommendation feedback。已有 [9/9 日志](C:/project/my-mate/tmp/p1-memory-workspace-20260915.log) 与这些有限目标一致。
3. **当前 funnel 是 Session 局部视图。** [memory-background-review.ts:166](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:166) 只读本 Session contexts，167 行只读本 Session feedback；A 写入的事实被新任务 B 召回，不会计入 A 的这张 funnel。这不等于 B 不能召回，但这张图无法回答长期跨任务复用是否有效。
4. **存在定向检索检查，缺少质量基准。** [memory-retrieval.test.ts:39](C:/project/my-mate/services/control-plane/test/memory-retrieval.test.ts:39) 有少量 paraphrase/CJK/生命周期样例，embedding 测试使用规则生成二维向量；[memory-intelligence-evaluation.ts](C:/project/my-mate/services/control-plane/src/memory-intelligence-evaluation.ts) 测 intent/operation 分类。它们都不是带相关性标注、负例和冲突事实的 precision@k/recall@k 基准。本轮所查报告、测试与指定日志没有当前可复核的错误事实注入率、模型使用收益、端到端额外延迟对比。八月历史指标不能作为这轮改进后的效果。

## Skill/Plugin：保留已有结构，不再扩接口

- Plugin 的 manifest/executor 验证、非 bundled Control Plane 执行的显式 trust、入口 realpath 边界和声明内注册均存在；[plugin-host.ts:463](C:/project/my-mate/services/control-plane/src/plugin-host.ts:463) 与 [同文件:546](C:/project/my-mate/services/control-plane/src/plugin-host.ts:546) 在注册失败后撤销该插件注册。
- Skill 有版本/instructions digest 绑定和 invocation mismatch 拒绝：[skill-host.ts:561](C:/project/my-mate/services/control-plane/src/skill-host.ts:561)。[skill-script-runner.ts:65](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:65) 物化 scope，[同文件:72](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:72) 配置 Docker 只读根、资源限额和按声明网络，[同文件:95](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:95) 验证变更后才合并。
- [skill-host.test.ts:274](C:/project/my-mate/services/control-plane/test/skill-host.test.ts:274) 的 scope 用例注入 `execDocker`；版本变更、升级权限差异、回滚也有测试源码。这些证明有明确可测合同，不能声称本轮执行了真实容器或所有 runtime 的端到端恢复。
- 本轮没有新依据否定现有 Agent Memory scope 和后台 workspace 修复，也没有验证竞品内部实现。Codex 内部长时 Memory、各竞品线上质量/延迟和未读实现均为**未知**，不据此给 My Mate 加分或扣分。

## 最少且有用的后续工作

1. **先统一当前视图所有权。** 复用现有 loader 保护，把“用户导航”与“后台刷新”调用语义分清；普通发送、resume 和失败/取消 cleanup 都检查 session/request ownership。验收只需一条实际 A 执行→B 草稿/已发送→A 完成/失败/取消的矩阵，检查选择、URL、项目、文本与 B running 状态。不要先重写 Studio。
2. **闭合 Memory 的事实链。** 搜索与 rebuild 复用 canonical reader；当前规模先关闭结果缓存即可消除 R9 的结果缓存缺口，不必立即新增跨进程缓存系统。fact/version/source/event 同事务，镜像/journal 作为可重试导出。沿用现有隔离 fixture，补无镜像 search/rebuild/restart、过期/跨进程状态变化、提交中断断言。
3. **增加一个小而真实的质量门槛。** 在 A 审核/提交、B 实际检索的固定多语言语料上标注相关事实、无关事实、冲突/过期事实，记录 precision@k、recall@k、错误事实注入率与 p50/p95 额外延迟。先测本地检索；之后经用户授权的真实模型验收再比较启用/禁用 Memory 的任务结果。funnel 保持流程解释角色，需要跨任务分析时按 memory ID/version 关联已有 context，暂不引入新的 Memory 平台或 provider 抽象。

本报告确认的是当前工作树的边界缺陷与证据缺口，不代表生产事故、完整 E2E 已执行或三项功能没有价值。实施应在架构评审与评分确认后另行开展。
