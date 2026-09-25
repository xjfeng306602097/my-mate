# Astra 当前复核：Memory、Skill/Plugin 与生产集成

评审日期：2026-09-15。对象为 `C:/project/my-mate` 当前工作树；本报告只读源码、定向测试和已有日志，不读取真实 Provider 密钥，也不把源码测试等同于已发布安装包能力。

## 结论与评分

这几个领域已经达到可用的 Agent Harness 结构，但仍未达到 Codex、Hermes 或 DeepSeek Harness 在长任务生产可靠性上的同等证据水平。当前建议评分：

| 领域 | 分数 | 判断 |
|---|---:|---|
| Memory 治理与检索 | **6.5/10** | canonical relational reader、scope、候选审核、版本和缓存指纹已有实现；事实/版本/生命周期事件仍可能分离，缺少带标注的检索质量基准。 |
| Skill / Plugin | **7.5/10** | manifest、版本/digest、权限 scope、运行时边界、注册失败回滚均有清晰合同和定向测试；真实容器及跨进程升级恢复尚未验收。 |
| UI 生产集成与并发 | **6.5/10** | session/request/selection generation 所有权保护已进入源码，异步 ownership 专项测试 7/7 通过；隔离打包应用的完整 E2E、重启和长任务矩阵仍未闭环。 |
| 事件一致性与跨进程恢复 | **6.0/10** | event sequence、SSE 游标、DAG/Agent inspection 合并逻辑较完整；Memory lifecycle 写入仍是独立步骤，部分兼容 journal 异常被吞掉。 |

评分锚点：4=主路径可用，6=有恢复结构和定向证据，8=跨入口/跨进程证据充分，10=持续生产指标与可重复基准。与竞品对比仅比较可观察机制：Codex 偏 app-server 事件和任务隔离，Hermes 偏可插拔工具/Skill 运行时，DeepSeek Harness 偏事件化、可组合 session；三者内部生产成功率未知，不据此臆测排名。

## 已确认的强项

- `memory-retrieval-index.ts` 当前优先读取 relational primary，并以 canonical digest、generation、TTL 和 embedding fingerprint 校验缓存；返回值使用 `structuredClone`。新增 canonical retrieval 测试覆盖删除镜像后搜索、rebuild、另一进程写入、scope 隔离、过期和调用方篡改，日志显示 2 项通过；既有 Memory 回归 15 项通过。
- Memory funnel 已提供 candidate → review → commit → recall 的可解释投影，敏感信息拦截、scope 校验、版本/source lineage 均存在。当前测试主要验证流程投影，不是模型回答质量。
- Skill host 对 instructions/manifest/script digest、版本解析、激活与显式调用不匹配有拒绝路径；Skill script runner 使用只读 Skill 挂载、受限 workspace、资源/网络声明和变更校验。
- Plugin host 对 manifest、能力声明、executor/runtime、Control Plane trust、入口 realpath 边界和注册失败回滚有明确处理。非 bundled Control Plane 插件默认不受信，降低任意代码进入主进程的风险。
- Studio 以 `workspaceSelectionGeneration`、`ownsTaskWorkspaceSelection` 和 `ownsTaskConversationRequest` 保护后台刷新；普通发送与 resume 路径均传递 `requiresSelectedSession`。异步 ownership 测试覆盖 A 完成/失败/取消期间切换到 B，及 resume 四路径，当前专项结果 7/7 通过。
- Agent inspection 通过 event identity、sequence 去重、SSE after-sequence 游标及终态映射合并历史和实时事件；UI 能展示 reasoning/progress/tool/lifecycle 事件，符合 Codex 类事件流产品形态。

## 仍然存在的缺口

### P1：Memory canonical commit 与 lifecycle event 未原子化

`memory-store.ts` 仍先写 canonical fact/version/source，再调用独立的 `appendMemoryLifecycleEvent`；`primary-store.ts` 的 fact transaction 不包含 lifecycle event。事件写入失败在 `memory-lifecycle-events.ts` 中存在吞错路径。进程退出或数据库锁冲突可能留下“事实已存在但 ledger 无法解释”的状态。应由一个 SQLite transaction 同时提交 fact/version/source/event；JSON mirror/journal 作为可重试、可观测的 derived export。必须补失败注入测试，证明事务失败时四者均不提交，并验证 legacy file-json backend 的补偿语义。

### P1：检索质量仍无生产级门禁

现有测试使用规则化二维 embedding 和手工 funnel context，缺少多语言相关/无关/冲突/过期标注集，以及 precision@k、recall@k、错误事实注入率、p50/p95 延迟门槛。Codex/Hermes/DeepSeek 风格的 Memory 都需要把“能存”与“被正确使用”分开验收。优先建立 deterministic evaluator，再在隔离 Provider 上做启用/禁用 Memory 的对照。

### P1：桌面并发和重启尚未完成真实 E2E

源码 ownership 修复已有定向验证，但历史隔离打包回归曾显示后台完成会把视图带回旧任务；当前安装包尚未以最新源码重建并复测。仍需实际打开 packaged app，验证 A 长任务运行时创建/编辑/发送 B，A 完成/失败/取消不改变 B 的 URL、workspace、draft、running indicator；再覆盖 Control Plane kill/restart、DAG 恢复和 Memory 跨任务召回。未完成前不能宣称达到 Codex 的任务并发可靠性。

### P2：跨进程缓存失效与导出可观测性

当前缓存已加入 canonical fingerprint，明显优于旧的纯 TTL，但每次查询仍可能扫描 primary；大规模部署需要数据库 generation/change feed 或短 TTL 上限。镜像/journal 导出失败应进入可查询 retry queue，并在 UI/metrics 体现 degraded 状态，不能只写日志或静默吞错。

### P2：Skill/Plugin 生命周期矩阵不足

源码合同偏强，但尚缺真实 Docker 镜像存在/缺失、容器中止、升级回滚、跨进程加载、插件能力撤销后的正在运行调用等 E2E。建议以 deterministic fake executor 先做 admission/revoke/restart 矩阵，再在受控容器环境验收资源和网络限制。

## 建议落地顺序

1. 先由 Terra 完成 Memory fact/version/source/lifecycle event 单事务及失败注入测试。
2. 建 deterministic Memory evaluator 和门禁，记录 precision@k、recall@k、错误事实注入率、p50/p95。
3. 重建隔离 Desktop package，实际执行 A/B 并发、spinner、DAG、CP 重启、Memory recall E2E，并记录 package hash。
4. 补 Skill/Plugin revoke、升级回滚和容器缺失的跨进程验收。
5. 根据真实 E2E 结果再调整分数；在此之前，整体仍约 6.6/10，架构完整度高于证据和生产可靠性。

## 证据索引

- [memory-canonical-retrieval.test.ts](C:/project/my-mate/services/control-plane/test/memory-canonical-retrieval.test.ts)：canonical/search/cache/scope 行为测试。
- [conversation-async-ownership.test.mjs](C:/project/my-mate/apps/studio/test/conversation-async-ownership.test.mjs)：A/B ownership 专项测试。
- [astra-memory-ui-validation.md](C:/project/my-mate/docs/reviews/2026-09-15/astra-memory-ui-validation.md)：上一轮缺陷与证据边界。
- [current-architecture-reassessment.md](C:/project/my-mate/docs/reviews/2026-09-15/current-architecture-reassessment.md)：统合评分和跨领域对照。
