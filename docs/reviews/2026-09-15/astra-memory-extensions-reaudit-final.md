# GPT-6 Astra：Memory / Skill / Plugin 最终只读复核

日期：2026-09-15。范围：当前工作区源码及隔离复现；未修改产品实现、真实 Provider 或真实数据配置。以下分数评价本次可观察的实现和证据，不代表与其他项目经过同一基准的排名。

| 范围 | 实现 / 10 | 验收证据 / 10 | 判断 |
| --- | ---: | ---: | --- |
| Memory | 7.2 | 6.8 | canonical 单次写入和读路径已有实质改进，但候选审批业务事务仍可部分提交，质量评估尚未接成真实检索门禁。 |
| Skill / Plugin 扩展 | 8.2 | 7.5 | 策略、版本和执行边界较完整；本轮证据主要是本地自动化，未重新执行真实容器或外部插件端到端验收。 |

## 确证发现

### 1. P1：候选审批失败后仍留下已生效 Memory

位置：[memory-store.ts:726](C:/project/my-mate/services/control-plane/src/memory-store.ts:726)、[memory-store.ts:740](C:/project/my-mate/services/control-plane/src/memory-store.ts:740)、[memory-store.ts:744](C:/project/my-mate/services/control-plane/src/memory-store.ts:744)、[memory-store.ts:759](C:/project/my-mate/services/control-plane/src/memory-store.ts:759)。

`approveMemoryCandidate` 先调用 create/update/deleteMemory 提交 Memory，再校验备注并提交 candidate。create 分支异常补偿只删除 JSON 兼容镜像，没有撤销 canonical Memory。因此这里的业务审批并未因底层单次 Memory 写入原子化而成为原子操作。

独立复现：在 `relational_primary` 临时数据库创建合法 create candidate，调用 `approveMemoryCandidate(id, { note: 'x'.repeat(501) })`。无需模拟磁盘、网络或数据库故障，即抛出 `note must be at most 500 characters`；随后读取到 candidate 为 `pending`，Memory 为 `active` 且数量为 1。生命周期表包含 `candidate_proposed` 和 `memory_created`，没有 `candidate_approved`。失败的审批已经影响后续权威读取，用户重试还可能创建重复 Memory。

最小修复：将所有输入校验前移，并复用现有 `writePrimaryMemoryTransaction`，在同一事务内提交 Memory、candidate 和相应生命周期事件，使用 pending 状态和预期 revision/version 的条件更新（CAS）防止重复审批；镜像在成功提交后导出。仅前移 note 校验是必要但不足的修复：能堵住这个触发器，但不能解决第二次提交失败。

验收：create/update/delete 三类审批分别覆盖非法 note、candidate 写入失败和正常成功；失败后 Memory/candidate/版本/生命周期整体保持原状，成功只产生一次一致的业务结果。

### 2. P2：过期泄漏率分子和分母同步递增，指标只能是 0 或 1

位置：[memory-funnel-evaluator.ts:35](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:35)、[memory-funnel-evaluator.ts:41](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:41)。

`expiryCandidates` 与 `expiryLeaks` 只在相同的过期命中分支中同时加一，再相除。因此它实际表示“是否出现过过期记录”，无法表达泄漏比例。独立复现使用 10 条 retrieved records，其中 1 条 expired，得到 `expiry_leak_rate: 1`；配置 `expiryLeakRate: 0.2` 时仍失败。默认零容忍阈值仍能拦截泄漏，但非零阈值和趋势比较不具有正确比例含义。

最小修复：明确分母语义；若衡量召回结果中的过期占比，用与 retrieved IDs 对齐、去重后的完整结果数量作分母；若衡量过期候选被召回的比例，则显式提供候选全集。不要把当前值作为百分比使用。

验收：0/10、1/10、10/10 分别返回 0、0.1、1，并覆盖阈值边界、空集合、重复 ID 和结果元数据缺失行为。

## 质量证据缺口：实际检索门禁与跨 Session 复用

位置：[memory-atomic-funnel.test.ts:92](C:/project/my-mate/services/control-plane/test/memory-atomic-funnel.test.ts:92)、[memory-background-review.ts:155](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:155)、[memory-background-review.ts:167](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:167)。

对 control-plane、scripts 和 .github 的调用搜索表明，`evaluateMemoryFunnel` 目前仅由上述测试调用，输入是手工填写的同一组 expected/retrieved IDs，而不是实际检索输出。因此该测试证明计算器可运行，不能证明实际 precision/recall 达标。`listSessionMemoryReviewFunnels` 只读取当前 Session 的 turn contexts 和 recommendation feedback；在 Session A 创建、Session B 召回/选择的 Memory，不会由 A 的这份投影展示复用。这是当前视图明确的范围限制，不是已证实的跨会话召回故障。

最小修复：把固定标注语料经过真实 provider-free 检索入口后再交给 evaluator，并将结果纳入既有验收入口；增加同 Workspace 跨 Session 的复用证据或明确标注 Session 局部统计。无需另建一套监控系统。

验收：混入无关、过期和错误作用域记录时门禁确实失败；A 写入、B 召回并反馈能在指定的跨会话证据中追溯，且不能混入其他 Workspace。

## 已确认的改进与扩展边界

Memory 的 canonical reader、缓存指纹/有效期重验，以及单次 Memory fact/version/source/event 写事务已在本轮基线中修复；不把旧问题再次计入缺陷。[primary-store.ts:190](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:190) 已提供多记录/候选/事件事务入口，审批问题可以继续复用它解决。

Skills 的验证覆盖 Agent skill_policy、显式/自动激活、lockfile、版本变更 fail closed、签名篡改、敏感资源扫描、一次性审批拒绝、Docker 不可用及 Agent Task workspace 范围。对应 [skill-host.test.ts:64](C:/project/my-mate/services/control-plane/test/skill-host.test.ts:64)、[skill-host.test.ts:204](C:/project/my-mate/services/control-plane/test/skill-host.test.ts:204)、[skill-host.test.ts:457](C:/project/my-mate/services/control-plane/test/skill-host.test.ts:457)。脚本执行使用 Docker、只读根文件系统、资源限制和任务范围的变更合并，见 [skill-script-runner.ts:71](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:71)。本轮没有证据支持将其描述成任意无隔离本机脚本执行。

Plugins 对非 bundled 的 control-plane 插件要求显式信任 ID，启用和加载都会检查；相应测试覆盖启用拒绝与信任撤销，见 [plugin-host.ts:281](C:/project/my-mate/services/control-plane/src/plugin-host.ts:281)、[capability-plugin-host.test.ts:93](C:/project/my-mate/services/control-plane/test/capability-plugin-host.test.ts:93)。被信任的进程内插件仍拥有宿主权限；这个信任模型不能被包装成恶意代码沙箱，但也不是本轮发现的绕过漏洞。

## 验证记录

- 主审本轮提供并由本复核读取的 [30/30 测试日志](C:/project/my-mate/tmp/review-current-memory-extensions-elevated.log)：memory-atomic-funnel、memory-lifecycle-events、memory-canonical-retrieval、skill-host、capability-plugin-host。此处明确是共享测试证据，并非本复核另跑第二遍。
- 本复核独立执行 [复现脚本](C:/project/my-mate/tmp/review-current/astra-memory-approval-repro.mts)，Node v24.19.0，退出码 0，包含上述两个缺陷的 assert；[输出日志](C:/project/my-mate/tmp/review-current/astra-memory-approval-repro.log) 保留本次复现结果。这里 probe 成功表示确认 bug 存在，不能作为功能验收通过。数据根为 `C:/project/my-mate/tmp/review-current/astra-approval-SBgxGx`；没有真实 Provider 请求。
- 首次运行被沙箱阻止 esbuild 子进程（spawn EPERM）；同一隔离脚本通过权限提升后成功。该环境限制没有被计入产品缺陷。

复现输出：

```json
{"candidate_status":"pending","active_memories":1,"lifecycle":[{"event_type":"candidate_proposed","count":1},{"event_type":"memory_created","count":1}]}
{"expired_count":1,"retrieved_count":10,"evaluation":{"cases":1,"precision":1,"recall":1,"expiry_leak_rate":1,"scope_violation_rate":0,"passed":false}}
```
