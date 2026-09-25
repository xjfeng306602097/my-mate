# Tasks continuity 实现独立复核（2026-09-16）

**最新结论：本轮直接复现的消息丢失、附件误归属、回执锁与事件序号 P1 已修正；最后的后台 reload 恢复与 recovery_required 审阅入口也已补齐。** 定向测试 14/14 通过；独立源码函数检查包含原 11 个场景及新增 2 个最终 delta 场景。未发现已覆盖场景中的未修复 P1；这些是源码函数证据，不能宣称完整后台队列 E2E 验收。

最终核对 app.js SHA-256：`9402f5974f7c0ac40da15de1c79807e01dc0483517d447f28efed9e8b6c1789e`。最终 delta 证据时间 `2026-09-16T04:30:29.321Z`，原 11 场景复跑时间 `2026-09-16T04:31:12.511Z`，两轮生成前后指纹一致。本轮只写报告和临时复核脚本，生产代码修复由 Terra 完成。没有真实 Provider 调用或 Electron E2E 结果来自本复核。

## 最后两项恢复契约已独立确认

Waiting queue 在 [app.js:21923](C:/project/my-mate/apps/studio/src/app.js:21923) 区分 `Retry queued messages` 和 `Review saved state`。重试函数 [app.js:11921](C:/project/my-mate/apps/studio/src/app.js:11921) 保留原 request_id，将可重试项转 awaiting_receipt，排除 recovery_required。审阅动作 [app.js:11939](C:/project/my-mate/apps/studio/src/app.js:11939) 使用 forceFresh、requiresSelectedSession、selectionGeneration 加载当前任务保存状态。

[app.js:1266](C:/project/my-mate/apps/studio/src/app.js:1266) 的后台恢复为 250ms / 1s / 4s 三次退避；timer 触发前释放调度标记。后台 close 安排恢复，online 重置尝试并处理已知内存 session queue。原来“只有 Remove、没有恢复动作”的 P1 已修正。

1. **recovery_required 已关闭原 P2。** settlement 保留独立状态，界面显示 Needs review of saved task state。复核曾发现新状态遗漏 drain guard，已同步并由 Terra 修复；最终 [app.js:11970](C:/project/my-mate/apps/studio/src/app.js:11970) 在 socket 工作前停住该队首。独立实际函数 fixture 直调 drain、Retry 后均为 0 send / 0 receipt，queue 与 requestId 不变；Review 仅 fresh-load A，携带正确 selectionGeneration=7。不能自动重新发原任务。

2. **后台 A、选中 B、reload 的正常 inventory 路径已补齐。** [app.js:1194](C:/project/my-mate/apps/studio/src/app.js:1194) 枚举当前 workspace 的 storage prefix，且只恢复 sessions/missions/workspace inventories 返回的已知 session；[app.js:9819](C:/project/my-mate/apps/studio/src/app.js:9819) 在 loadSessions 成功后调用。独立 fixture 连接真实 restore→read→queue→drain→settlement，确认只恢复 A，先 receipt(A,rA,{background:true})，active 回执不发送，B 仍选中且 visible queue 不变；其他 workspace 同名 A、未知 session 都被排除。受当前 inventory 过滤/可见性排除的 session 不在恢复范围，这属于明确的授权/发现边界，不能宣传为无条件枚举所有存储任务。

真实应用仍需验证：耗尽重试后网络恢复、receipt timeout、terminal/active/not_found/recovery_required 分支、后台队列的可发现提示。所有剩余边界与最小建议均已同步实现方和主审。

## 修正后确认的行为

| 场景 | 最新源码函数结果 | 结论边界 |
| --- | --- | --- |
| receipt=terminal | 释放 draining 锁，保留下一项并安排继续 | 未用真实 WebSocket |
| receipt=active | 释放锁，保留等待项 | 后续终态依赖事件到达 |
| receipt=recovery_required | 释放锁，不自动发送；再次 drain 仍停住 | 已显示独立审阅状态 |
| receipt timeout | 释放锁、保留消息 | 已有 receipt-first 手动重试入口 |
| terminal receipt 使用已见序号 | receipt 与 pending turn 正常结算 | 独立于事件序号去重 |
| terminal receipt 使用下一序号 | pending turn 正常结算，终态事件不被回执吞掉 | 无重复 Provider 调用证明来自本 fixture |
| A 附件读取期间切 B | POST 始终为 A；B 不写 A 附件；attachmentSaving=false | 已执行真实 prepareWorkspaceSessionChange |
| A 后台 socket close | pending 清理；安排 1 次 recovery | 三次退避、online 与手动重试接线已审 |
| recovery timer 再次调度 | 第二次可安排，不残留永久 timer 标记 | 持续离线时序待 E2E |
| receipt await 时追加 q2 | q1 完成后仍保留 q2 | 原旧数组覆盖问题已修复 |
| sessionStorage restore 后收到 idle | restore 与 idle 都触发所属 session drain | drain 本身以 Set 防重入 |

这些结果来自当前 `createAppRenderHarness` 提取并执行实际 app.js 函数，网络、DOM、计时器及文件读取延迟使用受控 fixture。不是 regex 命中，也不是完整浏览器运行。先前 `5f37e7` 快照中复现过的三项 P1 已保留在历史 JSON，不能继续当成当前缺陷结论。

## 其他范围核对

- **草稿与 pending 文件：** 已按 session/workspace scope 保存内存 snapshot；A/B 切换行为测试通过。sessionStorage 目前持久化的是 queue，未发送草稿与 File 对象不是跨 reload 持久化，不能宣称刷新后也恢复。
- **Route PUT guard：** [task-composer-controller.js:16](C:/project/my-mate/apps/studio/src/task-composer-controller.js:16) 捕获 selectionGeneration，成功、失败、finally 都检查归属；真实 App 在 [app.js:10884](C:/project/my-mate/apps/studio/src/app.js:10884) 附近接入 getSelectionGeneration/ownsSessionSelection。旧保存完成抢回 A 的定向测试已通过。
- **新建失败：** 定向测试确认创建拒绝时恢复输入、清理该请求 busy；不会继续使用旧 flow-probe 的缺陷期望作为验收。
- **同 requestId：** 前端队列保留稳定 request_id；后端 [conversation-websocket.ts:751](C:/project/my-mate/services/control-plane/src/conversation-websocket.ts:751) 先查 receipt 再决定执行。active/terminal/recovery_required 不能重新执行的设计路径存在。本复核没有独立验证跨进程、日志 retention 或 payload mismatch 下的完整幂等性；主审另行核对。
- **附件共同入口：** `createWorkspaceAttachmentRequest` 已改为显式 sessionId，文件读取与回写检查归属；切换时清理共享附件 busy。新建任务延迟创建、工作区 binding、mention materialization 的真实 UI 时序仍纳入主审 E2E，不以本文代替。

## 证据与复跑

- [最新 11 场景 JSON](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/continuity-implementation-results.json)
- [只读复核脚本](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/continuity-implementation-probe.mjs)
- [修复前 5f37e7 快照结果](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/continuity-implementation-results-5f37e7.json)
- [最终 2 场景 JSON](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/continuity-final-delta-results.json)
- [最终 delta 脚本](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/continuity-final-delta-probe.mjs)

从仓库根运行：`node tmp/review-current/uiux-recheck-0916/continuity-implementation-probe.mjs`，仅更新自身旁边 JSON。

最新定向命令：`node --test --experimental-test-isolation=none apps/studio/test/task-composer-continuity.test.mjs apps/studio/test/task-composer-controller.test.mjs`，**14/14 通过**。审阅过程中出现过的 fixture 缺 stub 已修复，不再保留为当前失败。没有在本任务启动/结束服务、修改 Provider 或更改产品代码。
