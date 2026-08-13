# P0 Closure Handoff

日期：2026-08-05  
仓库：`C:\project\my-mate`  
基线：`dd8d1b8`（工作区仍有历史会话留下的未提交修改）

## 已收口

1. Auto/Single/Workflow 路由减法：Auto 默认隐藏在首屏，Single 和已发布 Workflow 作为显式覆盖，命令兼容 `/single`、`/auto` 和 `/workflow`。
2. Task canonical status：Proposal review、confirmed launch、running、Gate、Change Set、Completed 和 Review needed 均收敛到唯一 Next action。
3. DAG Activity：局部刷新不再清空顶部入口；Guide 使用轻量 canonical guidance，资源尚未加载时也可渲染。
4. Agent timeline：持久 turn、tool、command、file 和 output 使用同一 Timeline/Activity/Outputs 结构；失败和等待项不会被折叠隐藏。
5. Turn fencing：Provider 到 Tool Executor 的 AbortSignal/turn_request_id 透传，副作用前后 fence 检查和中途抢占测试完成。
6. Change Set：Studio 与 Desktop 均发送稳定幂等键，Control Plane 以请求摘要保证 replay/conflict 语义。
7. Windows notification：Gate、授权、完成和 Schedule 通知有持久去重、水位和可操作导航目标。

## 证据入口

- Studio tests：`apps/studio/test/`
- Notification projector：`services/control-plane/test/notification-projector.test.ts`
- Desktop notification/security：`apps/desktop/test/notification-host.test.cjs`、`security-boundary.test.cjs`
- AgentDag 历史 R5/R6：`docs/evidence/agent-dag-control-flow-e2e-20260804/`

## 接手顺序

1. 用当前 Electron Desktop 做一次真实 Task：Auto 默认、Task options 选 Single、`/workflow` 打开 picker、完成通知点击直达 Task、Gate 通知进入 Inbox。
2. 在同一 Desktop 会话验证刷新、断连、Control Plane 重启和重复 Continue/Apply。
3. 保存脱敏截图和事件 JSON，更新 `docs/verification-evidence-index.json`。
4. 按 hunk 审计混合工作区，建立只包含本批改动的 staged snapshot。
5. 在隔离 candidate 和新 HEAD 上运行 `npm run check`、`npm test`、`npm run verification`。

## 禁止事项

- 不使用 `git reset --hard`、`git checkout --`、`git clean` 或批量回滚；
- 不修改 `services/control-plane/data/**`；
- 不把 Provider key、Desktop bridge token 或其他凭据写进代码、文档、日志、截图；
- 不把当前聚焦测试通过写成 clean release baseline；
- 不删除历史失败证据。

