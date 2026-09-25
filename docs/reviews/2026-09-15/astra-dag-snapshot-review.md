# Multiple Agent / DAG 当前快照只读复审

日期：2026-09-15。评审者：GPT-6 Astra。范围：当前未提交工作区的 DAG、子 Agent、依赖结果、预算与恢复；按 ponytail 原则追踪实际调用链，优先补已有边界，不建议重写框架。本轮未改产品或真实 Provider 配置。源码指纹：[snapshot-dag-source.json](C:/project/my-mate/tmp/review-current/snapshot-dag-source.json)。旧报告及旧日志保留，以下结果来自本次重新读取和隔离执行。

**实现成熟度 7.3/10，验证充分度 6.6/10。** 标尺：4 有主路径；6 有恢复及定向测试；8 跨入口和跨进程组合充分验证；10 需生产数据及可重复基准。约 ±0.5 判断误差。A4 已被当前完整 runner 回归证实修复；A5 已从“无 resolver”改善为“有可调用分页工具，但大 marker 与 pin 闭环未完成”。A6/A7 仍存在。不能把旧 127/127 算作当前快照的重新测试结果。

## 当前真实调用链与有效修复

1. [runner allowedTools](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:337) 对有依赖节点补入 `agent_dependency_result_read`，并传给 [turn dispatcher](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:4265)。[子会话 metadata](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:4107) 写入 DAG/task 身份；[工具 schema](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:798) 包括 result、field、digest、page 及页大小；[公开执行入口](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:3162) 调用受约束 reader。因此不能再报告“只有引用生成端”。
2. [bindDependencyResults](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1819) 现在先用原 binding 校验，成功后直接保留，而非重算覆盖。完整 runner 的 bad-digest 测试得到 `status=rejected, calls=0, digestWasOverwritten=false`。这是 A4 的当前修复证据；revision/producer 各变种尚未本轮重跑。
3. 当前 reader 在执行工具过程中经 schema 校验，限定当前 workspace 的 DAG/task 及直接上游，并校验字段 digest。本轮从真实 runner 的 turnHandler 接收 child session 和允许工具列表，通过公开 `executeConversationTool` 读取 7 页中文/emoji，拼回 canonical JSON 完全相同；错误 digest、跨 workspace 均拒绝。此处 Provider 使用 fixture，未实际向模型发请求，也未验证 native Worker 桥接。
4. Reviewer 指定 result 校验、返工失效绑定、空槽回填、lease fencing 和恢复仍有实现；未发现本轮新改动删除这些能力。普通依赖的修复应复用同一身份校验规则，避免另一套 reader 逐渐漂移。

## 当前确证问题

### D1 [P2] 大结果 marker 仍会丢失 digest/ref，公开 reader 无法从输入恢复内容（A5 残留）

定位：[页引用构造](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1575)、[全量引用进入 marker](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1594)、[提前降级](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1606)、[总预算降至 128 字节](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1687)。

触发：单字段 1,000,000 ASCII 字符；或多依赖总 bundle 压力导致字段降到 128 字节。当前代码将所有页 URL 放进 marker；空 preview 的 marker 已超预算时，直接返回 `{truncated:true, original_bytes:1000002}`。后面的短 marker 分支并不能挽救这个提前 return。

影响：工具 schema 必须提供字段 digest；bundle 只剩整个 result 的另一种 digest，消费者无法推导被删除字段的 canonical digest。增加 reader 没有完全闭合大结果读取。本轮动态输出 `hasDigest=false, hasRef=false`；这是同 helper 经真实 bundle 构造的输入数据缺失，未声称发生存储丢失。

最小修复：始终保留一个短 content_ref 或结构化 result/field/digest；不提前生成全部页 URL，由 reader 返回 page_count。字段最低预算至少能容纳必要身份；不能以无法解析的 marker 静默继续。

验收：真实消费者只拿 bounded bundle 和允许工具，分别读取 1 MB 字段及多依赖压缩场景的最后页并完整拼回；覆盖 Unicode 与极小预算，无法容纳身份时应显式 `input_budget_exceeded`。

### D2 [P2] 新 reader 可以读取未 pin 的同上游结果，字段 digest 不等于输入身份闭环

定位：[reader 找当前 consumer](C:/project/my-mate/services/control-plane/src/agent-dependency-result-reader.ts:49)、[遍历直接上游的全部结果](C:/project/my-mate/services/control-plane/src/agent-dependency-result-reader.ts:55)、[仅核字段 digest](C:/project/my-mate/services/control-plane/src/agent-dependency-result-reader.ts:66)。相对照：[runner 完整 binding 验证](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:1345)。

触发：消费者已经绑定 result R1，执行期间同上游存在 R2，调用者持有 R2 ID 和正确字段 digest。本轮在完整 runner 的子会话中新增 R2，然后通过公开工具读取，返回成功 `unpinnedReadAccepted=true`。它没有检查 `consumer.metadata.dependency_result_bindings`，也不重新核绑定 revision、producer、完整 result digest。

影响：输入消息和后续分页可以来自不同结果版本，恢复/重试时失去“该消费者始终读取同一 pin”的保证。范围限于同 DAG 的直接上游，当前证据不是跨 workspace 泄漏，也没有声称模型会自然获得所有 R2 ID/digest。

最小修复：按 consumer 的持久 binding 解析请求，要求 result_id 与 pin 一致，并复用既有完整身份验证后再读字段；有明确迁移模式时才允许缺 pin。将共享校验移动到已有结果模块即可，无需新服务。

验收：pin R1 后 R2 即使字段摘要正确也必须拒绝；原 result 的 revision/producer/其他 payload 变化必须拒绝；合法 R1 多页和明确迁移场景仍可读取。

### D3 [P2] 已启动 AgentRun 与活动 reservation 重复计数，合法并发被拒（A6 仍存在）

定位：[durable used + active + requested](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:160)、[准入公式](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:171)、[启动写入 agent_runs](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:4004)、[结束才 commit](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3019)。

触发：关系型 primary，两个独立节点，max runs=2，首个已创建 run 但 reservation 尚 active。当前真实 SQLite 顺序回归依然 `secondAdmitted=false`。

影响：本来可同时运行的两个节点退化为串行/预算阻塞；未证实超支。该回归是 store + 调用顺序复现，尚不是完整 relational-primary runner 的屏障测试。

最小修复：在 durable AgentRun/usage 创建事务里把 reservation 的 agent_runs 部分转为 consumed；其余 tool/runtime 维度按实际消耗转换，避免整条提前释放。

验收：max runs=2、concurrency=2 的完整 runner 使用屏障要求两个节点均 started 才放行，必须可达；第三节点必须拒绝。

### D4 [P2] reserve 提交后 generation 落盘前崩溃，新 owner 无法恢复同键（A7 仍存在）

定位：[同键 owner 检查](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:115)、[过期回收后仍检查旧键](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:137)、[先 reserve 的 generation 键](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2970)、[后更新 generation](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3898)。

触发：预留已提交，尚未保存新的 execution_generation 即退出；恢复 owner 对未派发节点使用同键。SQLite 回归在 TTL 到期后依然返回 `agent_dag_budget_idempotency_conflict`；相同 owner 的 expired 键返回 null，等待本身不恢复。

影响：正常恢复可能持续冲突或 budget blocked。store 行为当前动态确认；精确 kill 窗口跨进程验收仍欠缺。

最小修复：generation claim 与 reserve 同事务，或新 fenced owner 明确处理过期且未派发的预留并推进 generation；保留活 owner/已派发操作的幂等保护。

验收：reserve 提交后注入进程退出，换 owner/fence 后只 dispatch 一次并完成；活 owner 不可被接管，已结算执行不可重复。

## 尚未动态确证的组合风险

- **Settlement drain**：[成功回调 commit](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3019) 与 [失败回调 release](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:3038) 在 releaseSlot/finishWhenDrained 前。二者抛异常时 `.then` 返回的 rejected Promise 未被接住，slot 不释放，外层 drain 不能结束。代码风险明确，但本轮未注入 SQLite 故障，不将其列为已运行复现。最小方案用统一 settlement try/catch/finally，结算错误也驱动停止、abort、drain；测试提交/释放分别抛错时 runner 必须有限时间退出且 lease 不在仍运行的 sibling 前释放。
- **Reservation expiry**：[runner heartbeat](C:/project/my-mate/services/control-plane/src/agent-dag-runner.ts:2690) 只续 lease/authority；预算 renew API 在 [store](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:225) 存在而未接入。当前 TTL 是 task runtime+30 秒，正常期限内应足够；超时清理、阻塞事件循环或恢复长尾时 commit 可返回 null且调用者忽略。不要直接声称超支；先故障注入越过 TTL，再明确消费记录与过期预留的结算规则。
- **树级预算**：[子 DAG 继承父 policy](C:/project/my-mate/services/control-plane/src/conversation-tools.ts:2480)，[subagent spawn 创建独立 DAG](C:/project/my-mate/services/control-plane/src/subagent-provider.ts:291)，[reservation 聚合仅 dag_id](C:/project/my-mate/services/control-plane/src/agent-dag-budget-store.ts:169)。这是每 DAG 上限，不自动是整棵树总额。本轮未跑递归负载，不标为违反现有契约的确证 bug。先在 UI/协议明确语义；若要求整树成本上限，再以 root budget ledger 做原子扣减。
- **Skill 与工具投影**：[active Skill 与 ceiling 求交](C:/project/my-mate/services/control-plane/src/conversation-provider.ts:3093) 可能移除自动加入的 reader；需要定义 reader 是必需输入通道还是受 Skill 限制能力。当前成功证据没有激活 Skill，不能外推全部入口。验收加上 active Skill、Direct streaming/non-streaming、native Worker；只看到 runner allowedTools 不等于实际 Provider schema 都包含它。

## 本轮证据与执行边界

| 文件 | 当前结果 | 深度 |
|---|---|---|
| [snapshot-dag-pin-verified.log](C:/project/my-mate/tmp/review-current/snapshot-dag-pin-verified.log) | 1/1 通过；拒绝坏 pin、0 dispatch、pin 不变 | 当前完整 runner，fixture turn |
| [snapshot-dag-reader.log](C:/project/my-mate/tmp/review-current/snapshot-dag-reader.log) | 2/2 通过；既含正确读取，也明确断言当前缺陷行为 | runner child session + 公开工具/schema；大 marker helper |
| [snapshot-dag-budget.log](C:/project/my-mate/tmp/review-current/snapshot-dag-budget.log) | 2 个修复后期望断言失败 | 当前真实 SQLite store，确认 A6/A7 尚存 |
| [snapshot-dag-repros.log](C:/project/my-mate/tmp/review-current/snapshot-dag-repros.log) | 首次 node --test 子进程 EPERM | 沙盒限制，不算产品缺陷 |
| [snapshot-dag-pin.log](C:/project/my-mate/tmp/review-current/snapshot-dag-pin.log) | 旧断言未接收现在的合法 rejection | 过渡证据，以 verified 日志为准 |

脚本为 `snapshot-dag-pin.ts`、`snapshot-dag-reader.ts`、`snapshot-dag-budget.ts`，均在同一目录。用 `snapshot-dag-loader.mjs` TypeScript 单进程转译绕过子进程限制，不必升级权限；示例：设置隔离 MY_MATE_DATA_DIR 和 file-json 后执行 `node --experimental-sqlite --loader ./tmp/review-current/snapshot-dag-loader.mjs tmp/review-current/snapshot-dag-reader.ts`。runner fixture 沿用仓库 helper 的随机 case 数据根；SQLite fixture 为系统临时目录，不触碰真实数据。转译错误堆栈行号不是原 TS 行号，本文源码链接行号来自原文件检索。

没有重跑旧 127 项、全量类型检查、真实 Provider、UI、生产压力或进程精确 kill。新读工具的实际跨入口验收不足，因此实现略升而证据分不随新增代码自动上升。

## 架构取舍与竞品边界

保留显式 DAG、不可变结果 pin、review/rework 和 fenced recovery：它们解决了真实产品需求。下一步优先把新 reader 纳入原 binding 校验，以及 reserve→run→usage→settlement 的事务边界，复杂度集中在两条已有路径即可。无需为了评分新建调度框架、事件总线或统一大型抽象。

旧报告已读取的 Codex Subagents 文档描述并行委派、wait/followup 与沙盒继承；Hermes Architecture 描述多入口共享 AIAgent；本地 DeepSeek 文档描述 append-only session 重建及 subagent 启动前 capability 检查。这些仅提供设计参照，本轮没有重新运行三者，更没有同模型/同任务成功率。因此**不提供竞品实测分数**。My Mate 显式 DAG 治理更丰富的源码表象，不足以推导综合可靠性胜过它们；本轮可靠性优势只能落到上面具体通过的行为。
