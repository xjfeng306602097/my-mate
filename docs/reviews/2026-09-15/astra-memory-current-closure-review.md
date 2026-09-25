# Astra 当前闭合复核：Memory / Skills / Plugins

评审基线日期：2026-09-15，复核于 2026-09-16 完成。对象为 `C:/project/my-mate` 最新工作树，不是旧报告快照。只读产品源码，独立运行隔离测试与临时探针；未改产品代码、真实 Provider 配置或用户数据，未操作 Desktop。适用目录没有发现 AGENTS.md；遵循 ponytail 的端到端追踪与最小修复原则。

## 结论与评分

Memory 普通生命周期 mutation 的 expected-version 桥已闭合，候选审批事务、过期指标及真实本地检索 gate 也已修复，不能继续列为旧的开放缺陷。本轮新确证两个 P2，分别涉及 Skill 包身份绑定和 Plugin 禁用生命周期。

| 领域 | 实现 / 10 | 验证 / 10 | 评分依据 |
| --- | ---: | ---: | --- |
| Memory | **8.1** | **7.7** | canonical 单事务、CAS、派生导出重试和实际检索门禁完整度上升；已有第二进程与故障注入，仍是小语料和有限恢复矩阵。 |
| Skills | **7.7** | **7.2** | Agent policy、workspace scope、版本拒绝、升级权限审查和 Docker 执行边界存在；同版本包内容替换绕过旧 invocation 身份绑定，真实容器生命周期未验收。 |
| Plugins | **7.2** | **6.8** | manifest/入口 realpath/trust/注册回滚及正常禁用有效；没有 dispose 合同和注册代际封闭，禁用后可恢复可执行工具。 |

评分锚点：4=主路径可用，6=恢复结构及定向验证，8=跨入口/跨进程/异常边界有充分证据，10=长期生产指标与可复现比较。实现与验证分别评分；本报告不声称与 Codex、Hermes、DeepSeek 完成同条件生产比较。

## 本轮确证问题

### S-C1 · P2：同版本替换脚本和资源后，旧 Skill invocation 继续接受新包内容

位置：

- [skill-host.ts:504](C:/project/my-mate/services/control-plane/src/skill-host.ts:504)、[skill-host.ts:516](C:/project/my-mate/services/control-plane/src/skill-host.ts:516)：绑定及复用只比较 `skill_version` 和 `instructions_digest`。
- [skill-host.ts:544](C:/project/my-mate/services/control-plane/src/skill-host.ts:544)、[skill-host.ts:561](C:/project/my-mate/services/control-plane/src/skill-host.ts:561)：资源/脚本准入也仅比较上述两项。
- [skill-host.ts:675](C:/project/my-mate/services/control-plane/src/skill-host.ts:675)、[skill-host.ts:700](C:/project/my-mate/services/control-plane/src/skill-host.ts:700)：安装允许同版本包替换原目录，随后重新 discover。
- [skill-script-runner.ts:49](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:49)、[skill-script-runner.ts:75](C:/project/my-mate/services/control-plane/src/skill-script-runner.ts:75)：runner 从上述准入结果直接挂载当前包目录。

最小触发：安装并 load `1.0.0`，保持 version 和 SKILL.md 不变，修改声明脚本、该脚本 manifest digest、资源内容后重新 install。即便每次安装时脚本 digest 都合法，旧 invocation 仍原样复用，`readResource` 返回新资源，`resolveActiveScript` 返回新脚本 digest。

独立探针还调用了真实 `runSkillScript`，只在 `execDocker` 边界注入检查器，确认它实际准备挂载的新文件为第二版内容；没有真实执行容器。因此确证的是**包身份绑定及执行前准入缺陷**，不是已完成真实恶意脚本执行或容器逃逸验证。`installPermissionDelta` 对仅内容变更返回 `requires_review=false`；它已正确比较 runtime/workspace_access/network，不能把这一点误报成权限字段升级未检查。

影响：活动会话记录仍指向旧身份，却消费不同脚本和参考资料；既有 invocation 不能作为代码来源的稳定证据。同 version/SKILL.md 的多次包快照还使用相同 snapshot 名（[skill-host.ts:695](C:/project/my-mate/services/control-plane/src/skill-host.ts:695)），不应宣称可以精确回滚每次内容变体；这一附带回滚影响为源码推导，本轮未单独跑多次回滚探针。

信任边界：触发需要有权安装/更新本地 Skill，或可修改其来源；这不是不受信远程代码自动执行或宿主权限绕过。Docker workspace/网络边界仍适用。禁用后新脚本准入本轮确实被 `SKILL_PACKAGE_NOT_READY` 拒绝。

最小修复：复用包完整内容 digest，将 manifest、instructions、脚本和资源的身份绑定到 invocation；替换后旧 invocation fail closed。若产品规定同版本内容不可变，可首先拒绝同版本不同完整 digest 的安装；只绑定 manifest digest 仍不能覆盖无 digest 声明的资源/脚本变化。执行时使用已验证的不可变包快照，或至少重新校验声明的内容身份，避免缓存元数据与磁盘内容分离。

验收：同版本改脚本/资源（包括 manifest 不变但资源变化）、版本升级、回滚分别验证旧 invocation 拒绝及新 invocation 正常；改变内容后不能继续挂载旧身份名下的新包。

### P-C1 · P2：Plugin 禁用没有封闭遗留注册上下文，工具可恢复且继续执行

位置：

- [plugin-host.ts:91](C:/project/my-mate/services/control-plane/src/plugin-host.ts:91)、[plugin-host.ts:538](C:/project/my-mate/services/control-plane/src/plugin-host.ts:538)：插件模块只有同步 `register(context): void`，没有接收/保存 disposer。
- [plugin-host.ts:410](C:/project/my-mate/services/control-plane/src/plugin-host.ts:410)：disable 只 unregister 并把 loaded 设为 false。
- [plugin-host.ts:508](C:/project/my-mate/services/control-plane/src/plugin-host.ts:508)：保留的 context.registerTool 可继续注册，不检查 enable 状态、实例代际或注册窗口。
- [capability-registry.ts:469](C:/project/my-mate/services/control-plane/src/capability-registry.ts:469)、[capability-registry.ts:543](C:/project/my-mate/services/control-plane/src/capability-registry.ts:543)：删除当前注册项后，没有 host 状态约束阻止重新加入及执行。

最小触发：一个显式信任的临时 Control Plane 插件在 register 时保存 context（例如供延迟初始化回调使用）并注册工具；host disable 后该遗留回调再次调用 context.registerTool。独立探针确认 disable 后先 `hasTool=false`，再次注册后插件仍显示 `enabled=false`，但 `hasTool=true`；随后真实 `registry.executeTool` 调用纯本地回显 handler 成功。插件注册的进程事件 listener 也在 disable 后继续收到事件；返回的清理 callback 被忽略，因为当前合同不支持它。

影响：UI/host 所示“已禁用”与实际工具准入不一致；延迟初始化、重复 discover 或 reload 可保留旧资源。无 dispose 是当前明确的能力边界，禁用后恢复可执行工具则是已复现的生命周期一致性缺陷。

信任边界：该插件须已通过 `MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS`；受信任进程内代码本来就拥有宿主权限。本发现不意味着绕过不受信插件加载限制，也不能通过新增 dispose 把恶意进程内插件变成安全沙箱。

最小修复：按当前同步注册合同，在 register 返回后封闭 context，或在每次注册核对有效实例 generation；disable/discover/失败回滚统一使旧 context 失效。另加可选 disposer 并在卸载路径调用，明确运行中调用的 drain/cancel 语义。无需为此新建插件沙箱系统。

验收：保存旧 context 后 disable/reload/discover，旧回调不得恢复能力；listener/timer 清理调用恰好一次；新实例可注册；注册中途失败同样清理。对已经进入 handler 的调用需要单独说明和验证其停止策略。

## Memory 已闭合项及准确边界

| 旧问题 | 最新实现与独立证据 | 状态 |
| --- | --- | --- |
| 普通 mutation 未带 expected version | [memory-store.ts:282](C:/project/my-mate/services/control-plane/src/memory-store.ts:282) 传入事务；create supersede:446、update:543、delete:567、restore:593、expire:616 均带读取版本；[primary-store.ts:205](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:205) 在 [sqlite-database.ts:72](C:/project/my-mate/services/control-plane/src/db/sqlite-database.ts:72) 的 BEGIN IMMEDIATE 内检查后写入。 | 普通 relational lifecycle 的旧 S7 关闭。 |
| candidate 审批部分提交 | [memory-store.ts:793](C:/project/my-mate/services/control-plane/src/memory-store.ts:793) 一次事务提交 records/candidate/events，并检查 pending 与 target expected version；非法 note 前置校验。测试含 candidate 写失败触发器、非法 note、重复审批。 | 原 relational approval P1 关闭。 |
| fact/version/source/event 分离 | [primary-store.ts:209](C:/project/my-mate/services/control-plane/src/relational/memory/primary-store.ts:209) 同事务写，event 约束失败回滚；兼容镜像失败转重试。 | 普通 relational mutation 关闭。 |
| DELETE/restore 冲突映射不一致 | [app.ts:18339](C:/project/my-mate/services/control-plane/src/app.ts:18339)、[app.ts:18351](C:/project/my-mate/services/control-plane/src/app.ts:18351) 使用 sendMemoryStoreError；PATCH/DELETE/restore 的 HTTP 注入测试均 409/memory_conflict。非特定 SQLite 错误未被吞并。 | 关闭。 |
| expiry leak rate 只能 0/1 | [memory-funnel-evaluator.ts:47](C:/project/my-mate/services/control-plane/src/memory-funnel-evaluator.ts:47) 使用去重的检索总量作分母；测试覆盖 0/10、1/10、10/10、阈值等号与缺元数据。 | 关闭。 |
| evaluator 只测试手写 ID | [memory-atomic-funnel.test.ts:261](C:/project/my-mate/services/control-plane/test/memory-atomic-funnel.test.ts:261) 走 search/automatic recall，持久化 Session B context 与反馈；:289 的 4-query 小语料以 precision≥0.95/recall=1 验收，实际 1/1，并有干扰项负例失败。 | 本地真实路径门禁已接通；生产质量仍未证明。 |

canonical retrieval 的优先读取、scope/expiry 过滤、digest/generation/TTL 缓存失效及返回 clone 可由 [memory-retrieval-index.ts:229](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:229)、[memory-retrieval-index.ts:523](C:/project/my-mate/services/control-plane/src/memory-retrieval-index.ts:523) 追溯。本轮没有把大规模语义召回、真实 Provider 质量或回答使用正确率作为已验证结果。

## 验证缺口，不作为已复现 bug

1. 新第二进程用例将已保存的旧 version 传给底层事务，证实跨进程 stale rejection；它不等于对两条普通 HTTP mutation 在读取点建立同步屏障的真实竞态测试。所有普通 callers 已传预期版本的判断来自源码追踪。候选失败注入目前以 create 为主，update/delete/supersede 全矩阵尚不充分。
2. 新事务保证限定 `relational_primary`。file-json 明确保留多文件顺序写（[memory-store.ts:304](C:/project/my-mate/services/control-plane/src/memory-store.ts:304)、[memory-store.ts:811](C:/project/my-mate/services/control-plane/src/memory-store.ts:811)）；不能把旧后端也描述为原子。purge、恢复快照、密钥轮转属于不同运维路径，本轮没有验收其全业务 crash consistency；未据此重新打开普通 mutation 的已修复缺陷。
3. 本地 gate 是四个正向 query 和小规模干扰、过期、workspace/agent 隔离用例，没有规模化多语言、矛盾事实、真实 embedding、回答引用正确率、p95 延迟或长期启用/关闭 Memory 对照。跨 Session 已证实冻结召回 context 和 feedback，不等于真实模型已正确使用事实。
4. Skills 的现有 tests 验证了 Docker 参数/缺失、只读/写入及 Agent workspace scope，但使用注入 executor。真实容器的网络、资源、宿主进程中断、超时后容器是否终止未本轮执行；runner 目前只有 docker CLI timeout，没有持久容器 ID/显式 stop 路径，需实测其清理行为后再声称中止保证。
5. Plugin 信任撤销测试在 reset/discover 后拒绝加载；不证明环境变量在已加载进程里动态变化能即时清退代码。当前可信插件模型、尚无 dispose 的事实都应在文档中如实界定。

## 独立验证记录

- 在 `services/control-plane` 执行 `node --experimental-sqlite --import tsx --test test/memory-atomic-funnel.test.ts test/skill-host.test.ts test/capability-plugin-host.test.ts`：**31/31 通过，退出码 0**。其中 memory-atomic-funnel 为 13 个用例。[完整日志](C:/project/my-mate/tmp/review-current/astra-memory-closure-tests.log)。Node v22.12.0；首次沙箱阻止测试子进程 spawn EPERM，获准后同命令通过，环境限制不计产品缺陷。
- [独立探针](C:/project/my-mate/tmp/review-current/astra-memory-closure-probes.mts)：临时 file-json 数据、临时 installed Skill、显式信任临时 Plugin；第二次完整执行退出码 0。[探针日志](C:/project/my-mate/tmp/review-current/astra-memory-closure-probes.log)。探针成功表示确认上述问题存在，不能计作缺陷已修复。
- Skill 探针同时证明 disable 后新 admission 被拒；Plugin 探针直接执行纯回显 handler，不经过真实 Provider。Docker 仅替换为检查器，`actual_container_executed=false`。

探针关键输出：

```json
{"probe":"same-version-reinstall","old_invocation_reused":true,"new_script_accepted":true,"new_resource_read":true}
{"probe":"runner-admission","changed_bytes_reach_docker_boundary":true,"executor":"injected-inspector","actual_container_executed":false}
{"probe":"skill-disable","new_admission_blocked":true}
{"probe":"plugin-disable","listener_survives_disable":true,"disabled_plugin_reregisters_tool":true,"disabled_tool_executes":true}
```

建议本轮评审将旧 Memory 问题标记闭合，将两个扩展 P2 与容器/运维/规模化质量的验证缺口分别登记；本复核没有扩展实施。
