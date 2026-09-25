# 服务端持久会话队列：实现与验收

日期：2026-09-23。承接 [共享 Provider loop](./141-provider-loop-unification-2026-09-23.md)。

## 交付范围

Studio 等待消息改为服务端持久接受、后台按 Session 顺序投递。浏览器存储只保留尚未确认的消息和显示缓存；服务端确认前显示 `Not yet confirmed by server`。

本轮实现 **follow-up**：上一轮成功终结后开始一个新 Turn。没有实现轮内 steer，也不把队列消息追加到正在执行的 Provider history。前序失败、阻塞或存在可恢复 checkpoint 时，队列进入 `recovery_required`，不会隐式续跑。

关闭浏览器、切换 Task 或断开 WebSocket 不影响运行中的 Control Plane 消费队列。如果退出 Electron 同时关闭其内置 Control Plane，队列会保留，等服务下次启动后再消费。桌面完全退出后持续执行需要独立运行的 Control Plane；本轮没有修改桌面进程托管策略。

## 实现

- [conversation-inbox-store.ts](../services/control-plane/src/conversation-inbox-store.ts)：复用 SQLite 适配器与主数据库，事务保存正文、Provider/model、可选目标 Artifact、提交身份、请求 digest、前序请求 ID 和状态。即使其他业务使用 file-json，inbox 也使用 SQLite，以保证跨进程原子迁移。
- [primary-schema.ts](../services/control-plane/src/relational/conversation/primary-schema.ts) 与 [schema registrations](../services/control-plane/src/db/all-domain-schema-registrations.ts)：追加 `conversation:0025`，不修改旧迁移的 checksum。旧 JSON 导出不是完整 inbox 备份，应使用包含该表的 SQLite 一致性备份。
- [conversation-websocket.ts](../services/control-plane/src/conversation-websocket.ts)：普通发送与队列消费共用 `dispatchConversation`。Hub 启动扫描，之后每秒扫描；每个 Hub 最多同时投递 8 个 Session，每个 Session 仍受原 Turn lease/fencing 约束。
- [conversation-queue-client.js](../apps/studio/src/conversation-queue-client.js) 与 [app.js](../apps/studio/src/app.js)：先对账，再以原 request_id 迁移本地未确认项。取消也必须获得服务端确认。

服务端自动启动的 Turn 发布持久 `conversation.active` 事件。Studio 能接管没有本地发送 Promise 的任务，显示后续进度；其他 Hub 和重连客户端通过同一事件流恢复。

## 状态与竞态

```mermaid
stateDiagram-v2
  [*] --> queued: SQLite 提交后确认
  queued --> dispatching: 获得 Turn lease 并原子抢占
  queued --> cancelled: 原子取消
  dispatching --> completed: completed 回执已落盘
  dispatching --> recovery_required: 失败或结果不确定
  queued --> recovery_required: 撤权或前序需要恢复
  recovery_required --> cancelled: 用户移除队列项
```

1. 同 workspace/session/request_id 的 payload 与 principal 必须一致，重复提交返回原记录。
2. 抢占和取消竞争同一行。抢占后应使用 Stop 处理活动 Turn。取消先于接受到达时保留取消记录，阻止延迟 enqueue 再次启动。
3. 消费重新验证当前 Workspace membership。权限取入队权限与当前角色权限的交集，不切换到系统身份，也不因后续角色升级扩大授权。执行入口仍重验 Provider/model 与工具权限。
4. 前序未成功终结或待恢复时，后续不能越过它。普通 direct send 也不能绕过队列或重放已取消 ID。
5. 已存在 receipt 时只对账。已抢占、没有可信 terminal receipt 且原 lease 已失活时，进入 `recovery_required`；不承诺任意外部副作用 exactly-once。
6. 单 Session 最多 100 个未完成项，单条命令最多 1 MB。终态记录保留用于幂等对账，本轮不自动清除。

## WebSocket 协议

复用 `/api/sessions/:sessionId/conversation`，不增加 HTTP 端点。

| 命令 | 内容 | 回复 |
|---|---|---|
| `conversation.enqueue` | request_id、content、provider_connection_id、model、可选 target_artifact_id；mode 仅接受 follow_up | 持久化后 `conversation.queued`，随后队列快照 |
| `conversation.queue` | 可选 control_id | 该 Session 未完成队列快照 |
| `conversation.cancel_queued` | request_id、可选 control_id | 成功后队列快照；已抢占返回错误 |

快照回复类型是 `conversation.queue`，控制回复回传 control_id；失败使用 `conversation.queue_error`。队列确认与 `conversation.started` 不同，前者不表示 Provider 已启动。

旧 sessionStorage 队列按原 ID、原 Provider/model 对账。缺失 Provider/model 的旧项不会用当前选择悄悄替换。本轮支持文本 follow-up 和既有目标 Artifact 引用；尚未上传的文件、未落盘的 Workspace mention 会阻止入队并保留草稿。历史附件与上游产出仍按原会话上下文机制使用，不宣称新增了逐条附件版本冻结协议。

## 验证与证据边界

[conversation-inbox.test.ts](../services/control-plane/test/conversation-inbox.test.ts) 覆盖幂等接受、冲突、FIFO、取消竞态、撤权、真实 WebSocket 断开后消费、前序阻塞，以及 file-json/relational-primary 两种模式下两个新进程争抢。中断 fixture 覆盖已抢占、未写 receipt 就退出的恢复边界。

Studio 行为测试覆盖确认丢失后的对账、未确认项保留、Task 作用域、确认中追加消息和 recovery_required 不重发。现有 WebSocket 测试验证共用执行入口的回归。

验证结果：Control Plane 全套 228 个测试文件零失败；Studio 全套 499 项通过；根目录检查通过。随后补充的 payload/身份校验由 26 项针对性回归验证，最后的服务监听启动边界由 9 项 inbox 回归及类型检查验证；Studio 新增 4 项客户端测试也通过。不同运行的用例有重叠，不能相加当作独立测试总数。

命令、日志、最终源码哈希及各轮验证的版本边界见 [verification.json](../output/durable-conversation-inbox-20260923/verification.json)。

测试使用隔离数据和确定性 turn/Provider 替身，不是收费真实 Provider 验收，也不是通过 Electron 窗口点击的 UI E2E。没有修改生产 Provider 配置或创建发布安装包。
