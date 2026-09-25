# 当前架构支持评审（Astra，2026-09-15）

> 状态说明（主评审补注）：这是该 Astra 子任务在模型服务拦截前保存的记录，并非已完成的独立签署。主评审已复核相关源码，将认证问题限定为“缺失内部 secret 且入口可达”的配置条件，将审计原子性列为 P2，并补充了关系主存储检索的实际失败证据。最终优先级、分数和实测边界以 [当前统审](./current-architecture-reassessment.md) 为准。

本评审只读检查当前工作树，基于源码、已有定向日志和隔离复现；未改实现、真实配置或服务进程。旧评审中的 Agent Memory scope、后台 workspace 和 Gateway memory-review 路由问题已在当前代码/证据中修复，故不重复列入。

## 结论

控制面已经具备较完整的 Memory、Skill/Plugin、DAG 恢复和关系型主存储结构。当前仍有一个可直接伪造租户身份的 P1 安全缺陷，以及两个会使“审计真相”和跨进程检索一致性失真的 P1/P2 数据问题。桌面验收仍受已有 `tmp/desktop-harness-acceptance/draft-regression.log` 失败阻塞：后台完成不应把新草稿导航离开。

## 证实问题

### P1：未配置内部 HMAC secret 时可用空密钥伪造任意 owner 身份

- **位置**：`services/control-plane/src/request-security.ts:71-91`；入口 `services/control-plane/src/app.ts:4263-4279`；默认配置 `services/control-plane/src/config.ts:303`。
- **触发**：当 `MY_MATE_INTERNAL_AUTH_SECRET` 未设置时，普通 `/api` 请求仍进入 `resolveTrustedRequestContext`；只要提交 `x-my-mate-auth-context` 和用空字符串计算的 SHA-256 HMAC，即可通过签名校验。独立隔离复现得到 `ok:true`、`role:owner`、17 项权限。
- **后果**：攻击者可选择任意 principal/workspace 并取得 owner 权限，读取/修改 Memory、工作区和任务数据。`allowDevelopmentIdentity=false` 不会阻止该路径。
- **最小建议**：生产启动时若内部 secret 为空则拒绝所有带 auth headers 的签名上下文，并让非 development 模式直接 fail closed；增加“空 secret + forged headers 必须 401”的回归测试。开发身份只能由显式 development 配置启用。

### P1：Memory 生命周期审计不是与事实变更同一事务的权威真相

- **位置**：`services/control-plane/src/memory-lifecycle-events.ts:30-52`；`services/control-plane/src/memory-store.ts:250-278`。
- **触发**：`saveMemoryRecord` 先提交 canonical relational row，再单独调用 `appendMemoryLifecycleEvent`；事件函数捕获并吞掉所有异常，且 JSON journal 追加也在同一 catch 中。
- **后果**：数据库提交成功而生命周期事件写入失败时，事实存在却不可解释、不可重放；运营者无法证明创建/更新/删除/恢复的来源。跨进程或磁盘故障时会出现 serving truth 与 evidence truth 分叉。
- **最小建议**：把 memory mutation 与 lifecycle event 放入同一 relational transaction，失败则回滚；兼容 journal 作为派生导出。至少暴露持久化失败状态，不要静默吞掉 canonical 写入错误。

### P2：检索缓存只按本进程 generation 失效，跨进程变更和状态变化可返回陈旧结果

- **位置**：`services/control-plane/src/memory-retrieval-index.ts:486-507`。
- **触发**：`searchMemoryRetrievalCached` 命中 60 秒缓存时直接返回；generation 只在当前进程 `appendMemoryRetrievalJournal`/重建时递增。另一进程更新、删除、过期或改变 scope 后，本进程缓存不会感知。
- **后果**：自动 recall 在 TTL 内继续注入已删除/过期/权限变化前的 Memory；重启与多 worker 场景下行为不一致。
- **最小建议**：缓存键加入 canonical/index fingerprint 或版本水位，并在命中时读取轻量级跨进程变更标记；对 active/status/scope 做最小重检。缓存只能优化读取，不能绕过可见性判断。

## 强项

- Memory 记录有 scope、sensitivity、source、version、retention 和 lifecycle event；Agent scope 检索要求可信 `agentId`，无 identity 时排除。
- relational primary 对 memories、candidates、versions、sources、lifecycle 等有明确 cutover/readiness gate；写入使用 upsert 和版本表。
- Skill script 默认 Docker `--read-only`、无网络、资源上限、临时 workspace 和变更路径校验；Plugin manifest 校验 executor、权限 scope、entrypoint 越界和非 bundled Control Plane trust。
- Gateway 已公开 `GET /api/sessions/:id/memory-reviews`，并有 workspace/principal 认证与权限映射。

## 与 Hermes/DeepSeek Harness/QM 的对照

本结论只使用本地已读取源码和仓库资料，不虚构公开性能排名。My Mate 在治理字段、审核候选、敏感度、保留期和 Agent/Workspace 约束上更完整；DeepSeek Harness 的 append-only session/event 与 compaction replay 对“事件即真相”更清晰；Hermes 的 Memory provider 生命周期、后台串行队列、prefetch/shutdown 边界更成熟；QM 的当前 notebook/历史视图更易审阅。My Mate 仍应优先补事务化 evidence、跨进程缓存水位和真实 provider/UI 验收，而不是继续增加 schema。

## 评分（0 无实现，4 主路径，6 定向恢复，8 跨路径/跨进程，10 长期生产数据）

| 领域 | 分数 | 依据 |
|---|---:|---|
| Memory | 7 | 主存储、scope、review、retrieval 和定向恢复齐全；事务 evidence 与长期 capture-to-recall 数据不足 |
| Skill/Plugin | 7 | manifest、trust、executor、Docker 隔离和 scope 变更检查有覆盖；真实恶意插件/跨主机长跑未证实 |
| 验证可维护性 | 6 | 大量定向/进程重启证据和隔离测试；外部 Provider、打包桌面、跨进程缓存失效仍缺持续证据 |

## 未验证边界与验收门槛

- 现有日志主要是 mock/fake provider、本地 fixture 和控制面测试，不能证明外部 Provider wire-format、网络 TLS、模型输出或生产延迟。
- `tmp/desktop-harness-acceptance/draft-regression.log` 仍记录 Background completion must not navigate away from new draft；桌面跨窗口、重启、Memory funnel 的完整实际操作尚未闭环。
- Native folder picker 仍未验收；预置隔离目录只绕过了该步骤。
- 本评审未启动服务；若复测，必须先设置独立 `MY_MATE_DATA_DIR`，并记录数据库、journal、缓存 fingerprint 及失败原因。
