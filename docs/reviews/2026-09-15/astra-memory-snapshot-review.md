# GPT-6 Astra：Memory / Skills / Plugins 当前快照复核

日期：2026-09-15。只读产品审查；仅在 `tmp/review-current/snapshot-memory-*` 创建隔离测试、数据库及日志，未改真实数据、Provider 或产品代码。当前结论替代旧报告中 A8/A9 的未修复状态。

| 范围 | 实现 /10 | 验证 /10 | 结论 |
| --- | ---: | ---: | --- |
| Memory | 7.8 | 7.4 | relational-primary 审批已完成业务事务与候选/版本 CAS；真实本地检索及跨 Session context 新证据有效，仍缺完整入口/进程组合及生产基准。 |
| Skills / Plugins | 7.8 | 7.0 | 策略、激活、版本、任务目录、脚本容器与进程内插件信任边界明确；真实容器生命周期验收不足。 |

统一尺度：4 主路径可运行，6 有恢复机制与定向测试，8 跨入口/协议/进程组合充分验证，10 有持续生产数据和可重复比较基准。评分是实现及证据判断，非竞品同环境排名。

## A8 / A9 关闭判定

**A8 原始 P1 已关闭，仅针对 relational-primary 契约。** [memory-store.ts:718](C:/project/my-mate/services/control-plane/src/memory-store.ts:718) 在任何变更前校验 note；[memory-store.ts:783](C:/project/my-mate/services/control-plane/src/memory-store.ts:783) 将 Memory、candidate、生命周期事件与预期版本交给同一事务。[primary-store.ts:197](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:197) 在 `BEGIN IMMEDIATE` 内检查 candidate 的 pending/proposed_at 及 Memory current_version，再完成全部写入。reject 同样使用 pending CAS，见 [memory-store.ts:830](C:/project/my-mate/services/control-plane/src/memory-store.ts:830)。旧报告的“超长 note 后 active Memory 残留”不可继续作为现存缺陷引用。

独立补验证覆盖 create/update/delete：非法 note、candidate UPDATE 触发器抛错后，`memories / memory_versions / memory_sources / memory_candidates / memory_lifecycle_events` 五表的完整快照与操作前完全一致；成功分别生成 v1/v2/v2，后续 approve/reject 都拒绝已决候选。以真实 store 调用在读取后、事务开始前确定性交错普通更新，审批版本 CAS 正确拒绝，candidate 仍 pending，新编辑保留。该方式模拟跨连接竞争时序，**不是两个 OS 进程压力测试**。文件 JSON 分支明确保留多文件非事务语义，见 [memory-store.ts:801](C:/project/my-mate/services/control-plane/src/memory-store.ts:801)；不能把关系主存保证扩写成所有后端保证。

**A9 原始 P2 已关闭。** [memory-funnel-evaluator.ts:32](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:32) 去重 retrieved IDs，再对齐元数据；[memory-funnel-evaluator.ts:46](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:46) 使用全部去重检索结果作为过期/越界分母。新增 metadata gate 会拒绝漏传元数据的结果。独立重跑确认 0/10、1/10、10/10 和阈值相等行为通过。

## 本轮确定的问题：普通更新竞争没有领域冲突类型（P2）

位置：[memory-store.ts:284](C:/project/my-mate/services/control-plane/src/memory-store.ts:284)、[memory-store.ts:494](C:/project/my-mate/services/control-plane/src/memory-store.ts:494)、[primary-store.ts:174](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:174)。普通 `updateMemory` 先读取 v1，再构造 v2，但 `saveMemoryMutation` 不传 expectedMemoryVersions。如果在读后、事务前另一个连接完成同一 Memory 的候选审批 v2，普通更新尝试再次 `INSERT OR REPLACE memory_versions(v2)`。当前外键阻止替换并整体回滚，抛出原始 `ERR_SQLITE_ERROR: FOREIGN KEY constraint failed`。

实测确认批准 candidate 保持 approved、Memory 保持批准内容 v2、版本历史没有覆盖。**没有证据支持“丢失批准结果/历史损坏”**。问题是相同竞争在候选入口返回可识别的 `memory_conflict`，普通入口却泄漏底层异常；[app.ts:421](C:/project/my-mate/services/control-plane/src/app.ts:421) 只映射 `MemoryStoreError`，其余继续抛出。本轮没有执行 HTTP 入口，所以不声称实测了特定响应状态码。

最小修复：普通 update/delete/restore/expire/supersede 共用现有 expectedMemoryVersions 和 `rethrowMemoryTransactionConflict`，无需新锁服务；不要把所有 SQLite 约束错误一概转换成版本冲突。验收：两种交错方向都只有一个版本成功，另一操作返回 typed 409；五表一致，成功操作保留，失败操作无事件。补一个真实双进程竞争与相应 HTTP 用例即可。

## 质量评估与观测的准确边界

新增 [memory-atomic-funnel.test.ts:172](C:/project/my-mate/services/control-plane/test/memory-atomic-funnel.test.ts:172) 确实将小型标注语料送进 `searchMemoryRetrieval`，再把实际 hits 交给 evaluator。无关命中造成 precision gate 失败，过期及外 Workspace 记录未被召回。Session A 的候选经批准，Session B 的自动召回包含该 Memory，并冻结为 automatic_recall context。它有效关闭了“只有手填 retrieved IDs”这一旧证据缺口。

但这只是四条核心对照记录构成的负向质量用例：它证明门禁能抓住无关命中，未证明检索精度达到一个正向发布阈值；没有用户选择反馈、真实模型使用收益、语言/规模/近义干扰分布，也没有 UI/API 聚合展示验收。`evaluateMemoryFunnel` 当前仍仅由该测试文件调用，但 [test/run-all.mjs:28](C:/project/my-mate/services/control-plane/test/run-all.mjs:28) 会自动发现该测试，因而属于现有测试门禁；不能再说完全未接验收入口。

[memory-background-review.ts:166](C:/project/my-mate/services/control-plane/src/memory-background-review.ts:166) 的 funnel 仍读取指定 Session 的 contexts/feedback。A 生产、B 消费不会成为 A 的局部 funnel 复用统计。这是明确的观测范围限制，非跨 Session 召回失败。下一步最小验收是添加几组有明确正向阈值的真实检索语料，并在已有接口中注明 Session 范围；只有需要跨会话产品指标时才加 Workspace 聚合。

## 权威关系与扩展架构

Memory 的运行时权威已收敛为 cutover 后的关系表；JSON 镜像、检索索引、生命周期 JSONL 是提交后的派生产物，已有镜像失败重试测试。文件 JSON 兼容分支仍是单独一致性契约。实现类型 [types.ts:961](C:/project/my-mate/services/control-plane/src/types.ts:961) / [types.ts:1006](C:/project/my-mate/services/control-plane/src/types.ts:1006) 与客户端生成类型 [shared-types/control-plane.ts:68](C:/project/my-mate/packages/shared-types/src/control-plane.ts:68) 并存，本轮未确认具体字段漂移；不要把“类型同名”当作单一源已完成。审批分支重复构造更新/删除记录，增加普通入口与审批入口语义分化风险，本轮已确认的冲突类型差异就是例子。优先复用数据构造与事务前置条件，而非另建 Memory 服务层。

Skills 以声明包、Workspace policy、Session invocation、版本/指令摘要检查和脚本授权构成完整执行链；[skill-host.ts:556](C:/project/my-mate/services/control-plane/src/skill-host.ts:556) 在执行时重验就绪、激活及版本。脚本 [skill-script-runner.ts:71](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:71) 使用 Docker、只读根文件系统、网络模式、内存/CPU/PID 限制和任务范围副本，结果按 path scopes 校验后合并。旧证据覆盖策略拒绝、版本变化、签名篡改、一次性审批拒绝、Docker 不可用；本轮仅核对源码与既有测试位置，没有冒充重新运行真实 Docker。

Plugins 的 bundled / 显式 trusted control-plane 区分合理；启用与加载检查信任，entrypoint 做真实路径边界校验，声明外能力不能注册。进程内 trusted 插件天然拥有宿主权限，不能称为恶意代码沙箱。[plugin-host.ts:410](C:/project/my-mate/services/control-plane/src/plugin-host.ts:410) 的 disable 只注销 capability 并设置 loaded=false；[plugin-host.ts:538](C:/project/my-mate/services/control-plane/src/plugin-host.ts:538) 模块接口只调用 register，无 dispose。对当前纯 handler 插件这是可接受的简化；对拥有 timer、连接、订阅的第三方插件，禁用不保证释放资源，属于**生命周期设计限制**。支持这类插件前再加最小可选 dispose/取消协议及禁用后无继续副作用的用例；不把未承诺的任意服务热卸载列成已证安全绕过。

与已读竞品材料可做结构性比较：My Mate 在候选审核、Memory 生命周期与任务级扩展约束上已有明确治理结构，下一步应是统一运行规则和补组合验收；不能据此宣称超过 Codex/OpenClaw/QM 的实际记忆准确率或可靠性。本轮没有竞品同环境 benchmark，也没有新外部资料核验。

## 独立验证证据

- [9/9 回归日志](C:/project/my-mate/tmp/review-current/snapshot-memory-atomic.log)：产品测试的隔离副本仅调整 import 路径及数据根；源码断言保持原样。[副本](C:/project/my-mate/tmp/review-current/snapshot-memory-atomic.test.mts)。
- [专项探针](C:/project/my-mate/tmp/review-current/snapshot-memory-probe.mts) 与 [输出](C:/project/my-mate/tmp/review-current/snapshot-memory-probe.log)：三类审批五表快照、成功/重复决策、两个交错方向。最终退出码 0；探针成功同时确认上述已修复行为与残留错误类型问题。
- Node v22.12.0。最初因沙箱 spawn EPERM 未能运行，授权隔离执行后成功；测试副本第一次 `.ts` 位于无 ESM package 的目录产生 CJS/top-level await 转换错误，改为 `.mts` 后 9/9。两项均是测试环境调整，不记产品缺陷。
- 本轮未重跑全仓 typecheck、完整旧测试、真实 Provider、真实容器或 UI；不能给这些维度补写“通过”。
